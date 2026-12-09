import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveTaskReference } from '../scripts/task-identity.mjs';

const sourceScript = fileURLToPath(new URL('../scripts/companion.mjs', import.meta.url));

function accountHash(home) {
  let canonical = fs.realpathSync.native(home);
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  return createHash('sha256').update(canonical).digest('hex').slice(0, 8);
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orchestrator-companion-test-'));
  const scriptsDir = path.join(root, 'scripts');
  const referencesDir = path.join(root, 'references');
  const fakeHome = path.join(root, 'fake-home');
  const accountHome = path.join(root, 'account-home');
  const wrapperScript = path.join(scriptsDir, 'companion.mjs');
  const companionScript = path.join(root, 'vendor', 'codex-companion', 'scripts', 'codex-companion.mjs');

  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(referencesDir, { recursive: true });
  fs.mkdirSync(accountHome, { recursive: true });
  fs.mkdirSync(path.dirname(companionScript), { recursive: true });
  fs.copyFileSync(sourceScript, wrapperScript);
  for (const name of ['atomic-fs.mjs', 'cli-options.mjs', 'task-identity.mjs', 'task-monitor.mjs', 'public-output.mjs', 'running-tasks.mjs', 'task-failure.mjs', 'schema-validator.mjs', 'detached-runner.mjs']) fs.copyFileSync(new URL(`../scripts/${name}`, import.meta.url), path.join(scriptsDir, name));
  const schemasDir = path.join(root, 'schemas');
  fs.mkdirSync(schemasDir, { recursive: true });
  for (const name of ['code-change.schema.json', 'investigate.schema.json', 'test-run.schema.json', 'review.schema.json']) {
    fs.copyFileSync(new URL(`../schemas/${name}`, import.meta.url), path.join(schemasDir, name));
  }
  fs.copyFileSync(new URL('../references/worker-protocol.md', import.meta.url), path.join(referencesDir, 'worker-protocol.md'));
  fs.writeFileSync(path.join(referencesDir, 'accounts.json'), JSON.stringify({ accounts: { sample: accountHome } }));
  fs.writeFileSync(companionScript, `process.stdout.write(JSON.stringify({ rawOutput: 'fake task output', threadId: 'sample-fake' }));\n`);

  const drive = path.parse(fakeHome).root;
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    HOMEDRIVE: drive.slice(0, 2),
    HOMEPATH: drive ? fakeHome.slice(drive.length - 1) : fakeHome,
    CODEX_HOME: fakeHome,
    CODEX_SESSION_ID: ''
  };
  for (const name of ['SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }

  return {
    root,
    wrapperScript,
    accountHome,
    companionScript,
    env,
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function run(fixture, args) {
  const result = spawnSync(process.execPath, [fixture.wrapperScript, ...args], {
    cwd: fixture.root,
    env: fixture.env,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function runDry(fixture, args) {
  const result = run(fixture, [...args, '--dry-run']);
  return JSON.parse(result.stdout);
}

function assertAddedSelectionFields(selection, expected) {
  assert.equal(selection.model, expected.model);
  assert.equal(selection.effort, expected.effort);
  assert.equal(selection.modelSource, expected.modelSource);
  assert.equal(selection.effortSource, expected.effortSource);
}

test('new task records tier defaults and preserves the dry-run output shape', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  const output = runDry(fixture, ['task', '--account', 'sample', '--tier', 'light', 'compile']);

  for (const key of ['account', 'selection', 'script', 'args', 'sandbox', 'approvalPolicy', 'dangerScope', 'cwd', 'env']) {
    assert.ok(Object.hasOwn(output, key), `missing pre-existing dry-run field: ${key}`);
  }
  assert.equal(output.account, 'sample');
  assert.equal(output.selection.account, 'sample');
  assert.equal(output.selection.codexHome, fs.realpathSync(fixture.accountHome));
  assertAddedSelectionFields(output.selection, {
    model: 'gpt-6-luna', effort: 'max', modelSource: 'forwarded', effortSource: 'forwarded'
  });
  assert.equal(output.script, fixture.companionScript);
  assert.deepEqual(output.args, ['task', '--model', 'gpt-6-luna', '--effort', 'max', 'compile']);
  assert.equal(output.sandbox, 'read-only');
  assert.equal(output.approvalPolicy, 'never');
  assert.equal(output.dangerScope, null);
  assert.equal(output.cwd, fixture.root);
  assert.equal(output.env.CODEX_HOME, fs.realpathSync(fixture.accountHome));
});

test('danger dry-run uses the bundled companion and account-scoped data directory', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  const output = runDry(fixture, ['task', '--account', 'sample', '--tier', 'normal', '--danger', 'compile']);
  const expectedDataDir = path.join(fixture.env.HOME, '.agents', 'state', 'codex-orchestrator', 'companion', path.basename(fixture.accountHome) + '-' + accountHash(fixture.accountHome));

  assert.equal(output.script, fixture.companionScript);
  assert.equal(fs.existsSync(output.script), true);
  assert.equal(output.sandbox, 'danger-full-access');
  assert.equal(output.approvalPolicy, 'never');
  assert.match(output.dangerScope, /Worker sandbox unrestricted for this call/);
  assert.ok(output.args.includes('--danger'));
  assert.equal(output.env.CODEX_COMPANION_DATA_DIR, expectedDataDir);
  assert.equal(output.env.CLAUDE_PLUGIN_DATA, expectedDataDir);
  assert.equal(output.env.CODEX_HOME, fs.realpathSync(fixture.accountHome));
});

test('CODEX_ORCHESTRATOR_STATE_DIR overrides the default account data root', t => {
  // #2 makes account state configurable and keeps it out of the legacy Claude plugin directory.
  const fixture = makeFixture(); t.after(fixture.cleanup);
  const stateRoot = path.join(fixture.root, 'state-override');
  const result = spawnSync(process.execPath, [fixture.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', '--dry-run'], {
    cwd: fixture.root, env: { ...fixture.env, CODEX_ORCHESTRATOR_STATE_DIR: stateRoot }, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).env.CODEX_COMPANION_DATA_DIR.startsWith(path.join(stateRoot, 'companion')));
});

test('gc scans one selected account and returns JSON results', t => {
  // #25 exposes explicit, scoped stale-job cleanup and a machine-readable result.
  const fixture = makeFixture(); t.after(fixture.cleanup);
  const accountState = path.join(fixture.env.HOME, '.agents', 'state', 'codex-orchestrator', 'companion', path.basename(fixture.accountHome) + '-' + accountHash(fixture.accountHome));
  const workspaceRoot = fixture.root;
  let canonicalWorkspace = fs.realpathSync.native(workspaceRoot);
  if (process.platform === 'win32') canonicalWorkspace = canonicalWorkspace.toLowerCase();
  const workspaceHash = createHash('sha256').update(canonicalWorkspace).digest('hex').slice(0, 16);
  const workspaceSlug = path.basename(workspaceRoot).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const stateDir = path.join(accountState, 'state', workspaceSlug + '-' + workspaceHash);
  const job = { id: 'task-stale-123', threadId: 'stale-task', status: 'running', pid: null, createdAt: '2001-01-01T00:00:00Z' };
  fs.mkdirSync(path.join(stateDir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ jobs: [job] }));
  fs.writeFileSync(path.join(stateDir, 'jobs', job.id + '.json'), JSON.stringify(job));
  const result = spawnSync(process.execPath, [fixture.wrapperScript, 'gc', '--account', 'sample', '--json'], {
    cwd: fixture.root, env: fixture.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  const cleaned = JSON.parse(result.stdout).results.sample;
  assert.equal(cleaned.closed.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', job.id + '.json'), 'utf8')).status, 'failed');
});

test('missing bundled companion reports its fixed vendor path', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  fs.rmSync(fixture.companionScript);

  const result = spawnSync(process.execPath, [fixture.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', '--dry-run'], {
    cwd: fixture.root,
    env: fixture.env,
    encoding: 'utf8',
    windowsHide: true
  });

  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), `codex-orchestrator: Skill folder is incomplete: bundled codex-companion is missing: ${fixture.companionScript}`);
});

test('resume without model or effort reports task defaults', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  storeJobs(fixture, executions);
  const output = runDry(fixture, ['task', '--account', 'sample', '--resume', 'sample-task']);

  assert.equal(output.selection.account, 'sample');
  assertAddedSelectionFields(output.selection, {
    model: null, effort: null, modelSource: 'task-default', effortSource: 'task-default'
  });
  assert.deepEqual(output.args, ['task', '--resume', 'sample-task']);
});

test('explicit model and effort override tier defaults and are normalized in selection', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  const output = runDry(fixture, [
    'task', '--account', 'sample', '--tier', 'normal', '--model', '  custom-model  ', '--effort', ' XHIGH ', 'compile'
  ]);

  assertAddedSelectionFields(output.selection, {
    model: 'custom-model', effort: 'xhigh', modelSource: 'forwarded', effortSource: 'forwarded'
  });
  assert.deepEqual(output.args, ['task', '--model', '  custom-model  ', '--effort', ' XHIGH ', 'compile']);
  assert.ok(!output.args.includes('gpt-6.1-terra'));
  assert.ok(!output.args.includes('high'));
});

test('empty model and effort options report task defaults', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  storeJobs(fixture, executions);
  const output = runDry(fixture, ['task', '--account', 'sample', '--resume', 'sample-task', '--model=', '--effort=']);

  assertAddedSelectionFields(output.selection, {
    model: null, effort: null, modelSource: 'task-default', effortSource: 'task-default'
  });
  assert.deepEqual(output.args, ['task', '--resume', 'sample-task', '--model=', '--effort=']);
});

test('normal task invocation runs the isolated fake companion and relays stdout plus selection stderr', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);

  const result = run(fixture, ['task', '--account', 'sample', '--tier', 'normal', 'compile']);

  assert.equal(result.stdout, 'fake task output\n');
  const diagnostic = JSON.parse(result.stderr);
  assert.equal(Object.keys(diagnostic).length, 1);
  assert.equal(Object.hasOwn(diagnostic, 'orchestratorSelection'), true);
  const selection = diagnostic.orchestratorSelection;
  assert.equal(selection.account, 'sample');
  assert.equal(selection.codexHome, fs.realpathSync(fixture.accountHome));
  assertAddedSelectionFields(selection, {
    model: 'gpt-6.1-terra', effort: 'high', modelSource: 'forwarded', effortSource: 'forwarded'
  });
});

test('실패로 끝난 task 는 마지막 메시지와 별개로 orchestratorFailure 한 줄을 남기고 종료 코드를 전달한다', t => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const logFile = path.join(fixture.root, 'job.log');
  fs.writeFileSync(logFile, [
    '[t] Turn started.',
    '[t] Codex error: You hit your usage limit. try again at 3:47 AM.',
    '[t] Turn failed.',
    ''
  ].join('\n'));
  storeJobs(fixture, [{ id: 'task-fail-1', threadId: 'sample-fail', status: 'failed', createdAt: '2026-01-01', logFile }]);
  fs.writeFileSync(fixture.companionScript, [
    `process.stdout.write(JSON.stringify({ status: 1, rawOutput: 'last assistant message', threadId: 'sample-fail' }));`,
    'process.exitCode = 1;',
    ''
  ].join('\n'));

  const result = spawnSync(process.execPath, [fixture.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', 'compile'], {
    cwd: fixture.root, env: fixture.env, encoding: 'utf8', windowsHide: true
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /last assistant message/);
  const failure = result.stderr.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(line => line.orchestratorFailure)?.orchestratorFailure;
  assert.ok(failure, result.stderr);
  assert.equal(failure.type, 'usage_limit');
  assert.equal(failure.usageLimit, true);
  assert.equal(failure.account, 'sample');
  assert.equal(failure.taskId, 'sample-fail');
  assert.match(failure.message, /usage limit/);
  assert.ok(failure.commands.resume.includes('sample-fail'));
});

for (const form of ['separate', 'inline', 'default']) {
  test(`task monitor context resolves ${form} cwd without changing selection`, t => {
    const fixture = makeFixture();
    t.after(fixture.cleanup);
    fs.writeFileSync(fixture.companionScript, `process.stdout.write(JSON.stringify({rawOutput: process.env.CODEX_ORCHESTRATOR_CONTEXT}));\n`);
    const relative = 'work=space/subdir';
    const args = form === 'separate' ? ['--cwd', relative] : form === 'inline' ? [`--cwd=${relative}`] : [];
    const result = run(fixture, ['task', '--account', 'sample', '--tier', 'normal', '--prompt-file', '--cwd=decoy', ...args]);
    const context = JSON.parse(result.stdout);
    assert.equal(context.cwd, form === 'default' ? fixture.root : path.resolve(fixture.root, relative));
    const selection = JSON.parse(result.stderr).orchestratorSelection;
    assert.deepEqual(Object.keys(selection).sort(), ['account', 'codexHome', 'model', 'effort', 'modelSource', 'effortSource'].sort());
    assertAddedSelectionFields(selection, {
      model: 'gpt-6.1-terra', effort: 'high', modelSource: 'forwarded', effortSource: 'forwarded'
    });
  });
}

function storeJobs(fixture, jobs) {
  const canonical = fs.realpathSync.native(fixture.root);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  const dir = path.join(fixture.env.HOME, '.agents', 'state', 'codex-orchestrator', 'companion', path.basename(fixture.accountHome) + '-' + accountHash(fixture.accountHome), 'state', `${path.basename(fixture.root)}-${hash}`);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ jobs }));
  return dir;
}

const executions = [
  { id: 'task-aaa-111', threadId: 'sample-task', status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-12-31' },
  { id: 'task-bbb-222', threadId: 'sample-task', status: 'completed', createdAt: '2026-01-02' },
  { id: 'task-ccc-333', threadId: 'sample-task', status: 'running', createdAt: '2026-01-03' }
];

for (const command of ['status', 'result', 'cancel', 'task']) {
  test(`${command} resolves taskId to its newest record after two resumes`, t => {
    const f = makeFixture(); t.after(f.cleanup);
    storeJobs(f, executions);
    const args = command === 'task' ? ['task', '--resume=sample-task'] : [command, 'sample-task'];
    const output = runDry(f, [...args, '--account', 'sample', '--cwd', f.root]);
    assert.ok(resolvedArgs(f, args).includes(command === 'task' ? '--resume=task-ccc-333' : 'task-ccc-333'));
    assert.ok(!JSON.stringify(output).includes('task-ccc-333'));
    assert.equal(Object.hasOwn(output.selection, 'jobId'), false);
    if (command !== 'task') {
      assert.equal(output.selection.taskId, 'sample-task');
      for (const value of Object.values(output.selection.commands)) assert.ok(value.includes('sample-task'));
    } else assert.equal(Object.hasOwn(output.selection, 'commands'), false);
  });
  test(`${command} rejects job IDs as taskId input`, t => {
    const f = makeFixture(); t.after(f.cleanup);
    storeJobs(f, executions);
    for (const id of [executions[0].id, 'job-123']) {
      const args = command === 'task' ? ['task', '--resume', id] : [command, id];
      const result = spawnSync(process.execPath, [f.wrapperScript, ...args, '--account', 'sample', '--dry-run'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /No task found for taskId/);
    }
  });
  test(`${command} rejects an unknown task in this workspace`, t => {
    const f = makeFixture(); t.after(f.cleanup);
    storeJobs(f, executions);
    const args = command === 'task' ? ['task', '--resume', 'missing-task'] : [command, 'missing-task'];
    const result = spawnSync(process.execPath, [f.wrapperScript, ...args, '--account', 'sample', '--dry-run'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No task found for taskId missing-task/);
  });
}

test('cancel chooses the newest running job and respects terminal per-job records', t => {
  const f = makeFixture(); t.after(f.cleanup);
  const dir = storeJobs(f, executions.map(job => ({ ...job, status: 'running' })));
  fs.writeFileSync(path.join(dir, 'jobs', 'task-ccc-333.json'), JSON.stringify({ status: 'completed' }));
  assert.ok(resolvedArgs(f, ['cancel', 'sample-task']).includes('task-bbb-222'));
  for (const job of executions) fs.writeFileSync(path.join(dir, 'jobs', `${job.id}.json`), JSON.stringify({ status: 'completed' }));
  const result = spawnSync(process.execPath, [f.wrapperScript, 'cancel', 'sample-task', '--account', 'sample'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No running job found for taskId sample-task/);
});

test('a resume awaiting task creation is found by targetThreadId', t => {
  const f = makeFixture(); t.after(f.cleanup);
  storeJobs(f, [...executions, { id: 'task-ddd-444', targetThreadId: 'sample-task', createdAt: '2026-01-04', status: 'running' }]);
  assert.ok(resolvedArgs(f, ['status', 'sample-task']).includes('task-ddd-444'));
});

test('actual fake-plugin resume calls create two jobs and taskId queries follow them', t => {
  const f = makeFixture(); t.after(f.cleanup);
  const dir = storeJobs(f, [executions[0]]);
  fs.writeFileSync(f.companionScript, `
import fs from 'node:fs';
const file = ${JSON.stringify(path.join(dir, 'state.json'))};
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
if (args[0] === 'task') {
  const previous = state.jobs.find(j => j.id === args[args.indexOf('--resume') + 1]);
  if (!previous) throw Error('resume did not receive a job ID');
  state.jobs.push({ id: 'task-new-' + state.jobs.length, threadId: previous.threadId, status: 'running', createdAt: '2026-02-0' + state.jobs.length });
  fs.writeFileSync(file, JSON.stringify(state));
}
fs.writeFileSync(${JSON.stringify(path.join(f.root, 'captured-args.json'))}, JSON.stringify(args));
const selected = state.jobs.find(j => j.id === args[1]);
const payload = args[0] === 'status' ? { job: selected }
  : args[0] === 'result' ? { job: selected, storedJob: { threadId: selected.threadId, result: { rawOutput: 'done' } } }
  : args[0] === 'cancel' ? { jobId: selected.id, threadId: selected.threadId, status: 'cancelled' }
  : { threadId: 'sample-task', rawOutput: 'done' };
console.log(JSON.stringify(payload));
`);
  for (let i = 1; i <= 2; i++) {
    run(f, ['task', '--account', 'sample', '--resume', 'sample-task']);
    for (const command of ['status', 'result', 'cancel']) {
      const output = run(f, [command, '--account', 'sample', 'sample-task']);
      assert.ok(JSON.parse(fs.readFileSync(path.join(f.root, 'captured-args.json'), 'utf8')).includes(`task-new-${i}`));
      if (command === 'status') assert.ok(output.stdout.includes(`task-new-${i}`));
      else assert.ok(!output.stdout.includes('task-new-')); 
    }
  }
  assert.ok(resolvedArgs(f, ['task', '--resume', 'sample-task']).includes('task-new-2'));
});

test('taskId lookup does not cross workspace boundaries or interpret option values as IDs', t => {
  const f = makeFixture(); t.after(f.cleanup);
  storeJobs(f, executions);
  const other = path.join(f.root, 'other'); fs.mkdirSync(other);
  const result = spawnSync(process.execPath, [f.wrapperScript, 'status', '--cwd', other, 'sample-task', '--account', 'sample'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No task found for taskId/);
  const output = runDry(f, ['task', '--prompt-file', '--resume=decoy', '--resume', 'sample-task', '--account', 'sample']);
  assert.ok(output.args.includes('--resume=decoy'));
  assert.ok(resolvedArgs(f, ['task', '--prompt-file', '--resume=decoy', '--resume', 'sample-task']).includes(executions[2].id));
  assert.ok(!JSON.stringify(output).includes(executions[2].id));
});

test('git subdirectories resolve to the repository workspace state', t => {
  const f = makeFixture(); t.after(f.cleanup);
  const init = spawnSync('git', ['init', f.root], { encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr);
  storeJobs(f, executions);
  const child = path.join(f.root, 'child'); fs.mkdirSync(child);
  assert.ok(resolvedArgs(f, ['status', 'sample-task', '--cwd', child], child).includes(executions[2].id));
});

function resolvedArgs(f, args, cwd = f.root) {
  const forwarded = [...args];
  const dataDir = path.join(f.env.HOME, '.agents', 'state', 'codex-orchestrator', 'companion', path.basename(f.accountHome) + '-' + accountHash(f.accountHome));
  resolveTaskReference(forwarded, dataDir, cwd);
  return forwarded;
}

for (const json of [false, true]) {
  test(`status listing exposes taskId and jobId per record (${json ? 'JSON' : 'text'})`, t => {
    const f = makeFixture(); t.after(f.cleanup);
    storeJobs(f, executions);
    fs.writeFileSync(f.companionScript, `console.log(JSON.stringify({ running: [{ id: 'task-ccc-333', threadId: 'sample-task', status: 'running', logFile: '/task-ccc-333.log' }], recent: [{ id: 'task-aaa-111', threadId: 'sample-task', status: 'completed' }] }));`);
    const output = run(f, ['status', '--account', 'sample', ...(json ? ['--json'] : [])]);
    assert.match(output.stdout, /sample-task/);
    assert.match(output.stdout, /task-ccc-333/);
    assert.match(output.stdout, /task-aaa-111/);
    assert.doesNotMatch(output.stdout + output.stderr, /threadId|turnId|logFile/);
    assert.doesNotMatch(output.stderr, /jobId/);
    if (json) {
      const payload = JSON.parse(output.stdout);
      assert.equal(payload.running[0].taskId, 'sample-task');
      assert.equal(payload.running[0].jobId, 'task-ccc-333');
      assert.equal(payload.recent[0].jobId, 'task-aaa-111');
      assert.equal(Object.hasOwn(payload.running[0], 'id'), false);
    }
  });
}

test('first selection has no handle and pre-task stderr is preserved', t => {
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, `console.error('task-abc-123 failed before task creation'); process.exitCode = 1;\n`);
  const output = spawnSync(process.execPath, [f.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
  assert.equal(output.status, 1);
  const selection = JSON.parse(output.stderr.split('\n')[0]).orchestratorSelection;
  assert.deepEqual(Object.keys(selection).sort(), ['account', 'codexHome', 'model', 'effort', 'modelSource', 'effortSource'].sort());
  assert.doesNotMatch(JSON.stringify(selection), /taskId|jobId|commands|threadId/);
  assert.equal(output.stderr.split('\n')[1], 'task-abc-123 failed before task creation');
  assert.match(output.stderr, /failed before task creation/);
});

test('cancel without an ID cannot cancel a task before task creation', t => {
  const f = makeFixture(); t.after(f.cleanup);
  storeJobs(f, [{ id: 'task-abc-123', status: 'running' }]);
  const result = spawnSync(process.execPath, [f.wrapperScript, 'cancel', '--account', 'sample'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No taskId is available/);
  assert.doesNotMatch(result.stderr, /task-abc-123/);
});

test('fake task monitor emits only taskId commands after the initial account selection', t => {
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, `
import { pathToFileURL } from 'node:url';
const { createTaskMonitor } = await import(pathToFileURL(process.env.CODEX_ORCHESTRATOR_MONITOR));
const monitor = createTaskMonitor({ job: { id: 'task-abc-123', workspaceRoot: process.cwd() }, jobFile: '/task-abc-123.json', logFile: '/task-abc-123.log' }, { warnMs: 0, initialReportMs: 0, reportWarnMs: 0 });
monitor.start('stdio');
monitor.report({ threadId: 'created-task', turnId: 'internal-turn', workerReport: { text: 'plan', turnId: 'nested-turn' } });
console.log(JSON.stringify({ jobId: 'task-abc-123', threadId: 'created-task', turnId: 'internal-turn', rawOutput: 'done' }));
`);
  const output = run(f, ['task', '--account', 'sample', '--tier', 'normal', '--json']);
  assert.doesNotMatch(output.stdout + output.stderr, /task-abc-123|jobId|turnId|internal-turn|nested-turn|jobFile|logFile/);
  const events = output.stderr.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(Object.hasOwn(events[0].orchestratorSelection, 'taskId'), false);
  assert.equal(Object.hasOwn(events[0].orchestratorSelection, 'commands'), false);
  assert.equal(events.length, 3);
  for (const event of events.slice(1)) {
    const value = Object.values(event)[0];
    assert.equal(value.taskId, 'created-task');
    for (const command of Object.values(value.commands)) assert.ok(command.includes('created-task'));
  }
  assert.equal(JSON.parse(output.stdout).taskId, 'created-task');
});

for (const json of [false, true]) {
  for (const single of [false, true]) {
    test(`status ${single ? 'single task' : 'list'} shows taskId and jobId (${json ? 'JSON' : 'text'})`, t => {
      const f = makeFixture(); t.after(f.cleanup);
      storeJobs(f, executions);
      const records = [
        { ...executions[2], summary: 'task-list-item' },
        { ...executions[1], summary: 'task-list-item' },
        { ...executions[0], summary: 'task-list-item' },
        { id: 'task-pre-111', status: 'running' },
        { id: 'task-pre-222', status: 'running' }
      ];
      fs.writeFileSync(f.companionScript, `
const records = ${JSON.stringify(records)};
const single = ${single};
console.log(JSON.stringify(single ? { job: records[0] } : { running: [records[0], ...records.slice(3)], latestFinished: records[1], recent: [records[2]] }));
`);
      const output = run(f, ['status', '--account', 'sample', ...(single ? ['sample-task'] : []), ...(json ? ['--json'] : [])]);
      assert.doesNotMatch(output.stdout + output.stderr, /threadId|thread|execution|turnId/);
      assert.doesNotMatch(output.stderr, /jobId/);
      if (json) {
        const payload = JSON.parse(output.stdout);
        const items = single ? [payload.job] : [...payload.running, payload.latestFinished, ...payload.recent];
        assert.equal(items.length, single ? 1 : 5);
        assert.equal(items.filter(item => item.taskId === 'sample-task').length, single ? 1 : 3);
        assert.deepEqual(new Set(items.map(item => item.jobId)), new Set((single ? records.slice(0, 1) : records).map(item => item.id)));
        assert.equal(items[0].summary, 'task-list-item');
      } else {
        const lines = output.stdout.trimEnd().split('\n');
        assert.equal(lines.length, single ? 1 : 5);
        assert.equal(lines[0], 'Task: sample-task | Job: task-ccc-333 | running | task-list-item');
        if (!single) {
          assert.equal(lines.filter(line => line.startsWith('Task: sample-task | Job:')).length, 3);
          assert.equal(lines.filter(line => line.startsWith('Task not created | Job:')).length, 2);
        }
      }
    });
  }
}

test('JSON text fields and non-JSON stderr preserve literal worker text', t => {
  const f = makeFixture(); t.after(f.cleanup);
  storeJobs(f, executions);
  const text = 'task-list-item task-ccc-333 review-list-item job-list-item';
  fs.writeFileSync(f.companionScript, `
console.error(${JSON.stringify(text)});
console.error(JSON.stringify({ orchestratorWarning: { summary: ${JSON.stringify(text)}, rendered: ${JSON.stringify(text)}, errorMessage: ${JSON.stringify(text)} } }));
console.log(JSON.stringify({ job: { id: 'task-ccc-333', threadId: 'sample-task' }, storedJob: { summary: ${JSON.stringify(text)}, rendered: ${JSON.stringify(text)}, errorMessage: ${JSON.stringify(text)} } }));
`);
  const output = run(f, ['result', 'sample-task', '--account', 'sample', '--json']);
  const payload = JSON.parse(output.stdout);
  for (const field of ['summary', 'rendered', 'errorMessage']) assert.equal(payload.storedJob[field], text);
  const diagnosticLines = output.stderr.trimEnd().split('\n');
  assert.equal(diagnosticLines[1], text);
  const warning = JSON.parse(diagnosticLines[2]).orchestratorWarning;
  for (const field of ['summary', 'rendered', 'errorMessage']) assert.equal(warning[field], text);
  assert.doesNotMatch(output.stdout, /jobId/);
});

test('help and documentation use taskId and status-only jobId terminology', t => {
  const f = makeFixture(); t.after(f.cleanup);
  const output = run(f, ['help']).stdout;
  assert.match(output, /status \[taskId\]/);
  assert.match(output, /--resume <taskId>/);
  assert.match(output, /Status shows taskId and jobId for each job/);
  assert.doesNotMatch(output, /threadId|thread|execution|turnId/);
  const documentation = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.doesNotMatch(documentation, /threadId|thread|execution|turnId/);
});

test('task --detach runs independently and watch survives caller cancellation without stopping worker', async t => {
  const f = makeFixture();
  t.after(f.cleanup);
  const markerFile = path.join(f.root, 'worker-completed.txt');
  fs.writeFileSync(f.companionScript, `
import fs from 'node:fs';
console.error(JSON.stringify({ orchestratorProgress: { report: { sequence: 1, text: '[첫 보고] 작업 시작' } } }));
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(markerFile)}, 'done');
  process.stdout.write(JSON.stringify({ rawOutput: 'detached task ok', threadId: 'sample-detached' }));
}, 1800);
`);

  const logFile = path.join(f.root, 'detached.log');
  const launch = run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logFile, 'compile']);
  const info = JSON.parse(launch.stdout);
  assert.equal(info.detached, true);
  assert.ok(Number.isInteger(info.pid) && info.pid > 0);
  assert.equal(info.logFile, logFile);
  assert.ok(info.watchCommand.includes('watch'));

  // Start a watcher and kill it mid-run to simulate caller force cancellation.
  const watcher = spawn(process.execPath, [f.wrapperScript, 'watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '150'], {
    cwd: f.root,
    env: f.env,
    stdio: 'pipe',
    windowsHide: true
  });
  await new Promise(resolve => setTimeout(resolve, 400));
  watcher.kill('SIGTERM');
  await new Promise(resolve => watcher.once('close', resolve));

  // Re-attach watch: worker must have survived and finished cleanly.
  const watched = run(f, ['watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '150', '--json']);
  const payload = JSON.parse(watched.stdout);
  assert.equal(payload.status, 'exited');
  assert.equal(payload.exitCode, 0);
  assert.match(payload.output, /detached task ok/);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), 'done');
  assert.match(watched.stderr, /orchestratorSelection/);
  assert.match(watched.stderr, /orchestratorProgress/);
});

test('task --detach propagates non-zero exit code and failure diagnostics to watch', t => {
  const f = makeFixture();
  t.after(f.cleanup);
  const jobLog = path.join(f.root, 'job.log');
  fs.writeFileSync(jobLog, '[t] Codex error: You hit your usage limit.\n');
  storeJobs(f, [{ id: 'task-det-fail', threadId: 'sample-det-fail', status: 'failed', createdAt: '2026-01-01', logFile: jobLog }]);
  fs.writeFileSync(f.companionScript, `
process.stdout.write(JSON.stringify({ status: 1, rawOutput: 'partial output', threadId: 'sample-det-fail' }));
process.exitCode = 1;
`);
  const logFile = path.join(f.root, 'detached-fail.log');
  const info = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logFile, 'compile']).stdout);
  const watched = spawnSync(process.execPath, [f.wrapperScript, 'watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '100'], {
    cwd: f.root,
    env: f.env,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(watched.status, 1);
  assert.match(watched.stdout, /partial output/);
  assert.match(watched.stderr, /orchestratorFailure/);
  assert.match(watched.stderr, /usage_limit/);
});

test('task --log-file without --detach is rejected and --detach --dry-run previews logFile', t => {
  const f = makeFixture();
  t.after(f.cleanup);
  const bad = spawnSync(process.execPath, [f.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', '--log-file', 'out.log', 'compile'], {
    cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--log-file on task requires --detach/);

  const preview = runDry(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', 'out.log', 'compile']);
  assert.equal(preview.detached, true);
  assert.equal(preview.logFile, path.resolve(f.root, 'out.log'));
});

test('watch --wake-on-alert wakes on initial report and warning, skips normal progress, and resumes without duplicates', t => {
  const f = makeFixture();
  t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, `
setTimeout(() => console.error(JSON.stringify({ orchestratorProgress: { report: { sequence: 1, text: '[첫 보고] 계획 확인' } } })), 150);
setTimeout(() => console.error(JSON.stringify({ orchestratorProgress: { report: { sequence: 2, text: '[진행 1/2] 작업 중' } } })), 700);
setTimeout(() => console.error(JSON.stringify({ orchestratorWarning: { type: 'worker_inactivity', silentMs: 240000 } })), 1200);
setTimeout(() => {
  process.stdout.write(JSON.stringify({ rawOutput: 'wake flow ok', threadId: 'sample-wake' }));
}, 2200);
`);
  const logFile = path.join(f.root, 'wake.log');
  const info = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logFile, 'compile']).stdout);

  const first = run(f, ['watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '100', '--wake-on-alert', '--json']);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.status, 'alert');
  assert.equal(firstPayload.alerts.some(a => a.kind === 'initial_report'), true);
  assert.ok(firstPayload.resumeWatchCommand.includes('--wake-on-alert'));

  const second = run(f, ['watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '100', '--wake-on-alert', '--json']);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.status, 'alert');
  assert.equal(secondPayload.alerts.some(a => a.kind === 'initial_report'), false);
  assert.equal(secondPayload.alerts.some(a => a.kind === 'warning' && a.type === 'worker_inactivity'), true);

  const finalRes = run(f, ['watch', '--pid', String(info.pid), '--log-file', logFile, '--poll-interval-ms', '100', '--wake-on-alert', '--json']);
  const finalPayload = JSON.parse(finalRes.stdout);
  assert.equal(finalPayload.status, 'exited');
  assert.equal(finalPayload.exitCode, 0);
  assert.match(finalPayload.output, /wake flow ok/);
  assert.equal(fs.existsSync(`${logFile}.watch.json`), false);
});

test('watch silence timeout alerts in wake-on-alert mode and streams watch_silence warning in default mode', t => {
  const f = makeFixture();
  t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, `
setTimeout(() => {
  process.stdout.write(JSON.stringify({ rawOutput: 'silent worker finished', threadId: 'sample-silent' }));
}, 4000);
`);
  const logA = path.join(f.root, 'silent-wake.log');
  const infoA = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logA, 'compile']).stdout);
  const wakeRes = run(f, ['watch', '--pid', String(infoA.pid), '--log-file', logA, '--poll-interval-ms', '100', '--silence-timeout-ms', '450', '--wake-on-alert', '--json']);
  const wakePayload = JSON.parse(wakeRes.stdout);
  assert.equal(wakePayload.status, 'alert');
  assert.equal(wakePayload.alerts.some(a => a.kind === 'silence_timeout' && a.type === 'watch_silence'), true);
  const finishA = run(f, ['watch', '--pid', String(infoA.pid), '--log-file', logA, '--poll-interval-ms', '100', '--silence-timeout-ms', '5000', '--wake-on-alert', '--json']);
  assert.equal(JSON.parse(finishA.stdout).status, 'exited');

  const logB = path.join(f.root, 'silent-stream.log');
  const infoB = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logB, 'compile']).stdout);
  const streamRes = run(f, ['watch', '--pid', String(infoB.pid), '--log-file', logB, '--poll-interval-ms', '100', '--silence-timeout-ms', '450', '--json']);
  assert.equal(JSON.parse(streamRes.stdout).status, 'exited');
  assert.match(streamRes.stderr, /"type":"watch_silence"/);
});


test('help runs through a directory junction alias', t => {
  // #1 requires canonical entrypoint detection for symlink and junction invocation paths.
  const f = makeFixture(); t.after(f.cleanup);
  const linked = path.join(f.root, 'linked-scripts');
  try { fs.symlinkSync(path.dirname(f.wrapperScript), linked, 'junction'); }
  catch (error) { t.skip('Directory junction unavailable: ' + error.message); return; }
  const result = spawnSync(process.execPath, [path.join(linked, 'companion.mjs'), 'help'], {
    cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/);
});

test('detached worker separates stderr and stdout and parses structured JSON', t => {
  // #16 requires a dedicated stdout sidecar so the complete worker JSON remains parseable.
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, "console.error('diagnostic only'); process.stdout.write(JSON.stringify({rawOutput:'done',threadId:'sample-structured'}));");
  const logfile = path.join(f.root, 'streams.log');
  const launched = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, '--json', 'compile']).stdout);
  const watched = run(f, ['watch', '--pid', String(launched.pid), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
  const payload = JSON.parse(watched.stdout);
  assert.equal(payload.stdoutFile, logfile.replace(/\.log$/i, '.stdout.log'));
  assert.equal(payload.result.taskId, 'sample-structured');
  assert.match(fs.readFileSync(logfile, 'utf8'), /diagnostic only/);
  assert.match(fs.readFileSync(payload.stdoutFile, 'utf8'), /sample-structured/);
  assert.doesNotMatch(fs.readFileSync(logfile, 'utf8'), /sample-structured/);
});

test('watch preserves UTF-8 across a multibyte chunk boundary and stores byte offsets', t => {
  // #15 commits only whole lines and preserves split multibyte characters on the next read.
  const f = makeFixture(); t.after(f.cleanup);
  const log = path.join(f.root, 'utf8-boundary.log');
  const meta = log.replace(/\.log$/i, '.meta.json');
  const stateFile = log + '.watch.json';
  const marker = '{"orchestratorSelection":{}}\n';
  const reportText = '\uD55C\uAE00 \uC2DC\uC791';
  const report = Buffer.from(JSON.stringify({ orchestratorProgress: { report: { sequence: 1, text: reportText } } }) + '\r\n');
  const split = report.indexOf(Buffer.from(reportText)) + 1;
  fs.writeFileSync(meta, JSON.stringify({ runId: 'utf8-fixture', pid: process.pid, status: 'running' }));
  fs.writeFileSync(log, Buffer.concat([Buffer.from(marker), report.subarray(0, split)]));

  const script = [
    "import fs from 'node:fs';",
    "import assert from 'node:assert/strict';",
    "import { watchDetachedTask } from " + JSON.stringify(new URL('../scripts/detached-runner.mjs', import.meta.url).href) + ";",
    "const [log, stateFile, markerLength, tail] = process.argv.slice(1);",
    "await watchDetachedTask({ logFile: log, wakeOnAlert: true, json: true, pollIntervalMs: 100, timeoutMs: 3000,",
    "  onDiagnostic(line) {",
    "    if (JSON.parse(line).orchestratorSelection) fs.appendFileSync(log, Buffer.from(tail, 'hex'));",
    "    else assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).offset, Number(markerLength));",
    "  }",
    "});"
  ].join('\n');
  const res = spawnSync(process.execPath, [
    '--input-type=module', '-e', script, log, stateFile, String(Buffer.byteLength(marker)), report.subarray(split).toString('hex')
  ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.equal(res.status, 0, res.error?.message ?? res.stderr);
  const alert = JSON.parse(res.stdout);
  assert.equal(alert.status, 'alert');
  assert.equal(alert.alerts[0].text, reportText);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.offset, Buffer.byteLength(marker) + report.length);
  assert.equal(state.pid, process.pid);
  assert.equal(state.runId, 'utf8-fixture');
});

test('watch rejects a supplied PID that differs from metadata', t => {
  // #14/#18 prevents a watcher from binding to a different run after a PID or log path is reused.
  const f = makeFixture(); t.after(f.cleanup);
  const logfile = path.join(f.root, 'pid-check.log');
  const launch = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile']).stdout);
  const mismatch = spawnSync(process.execPath, [f.wrapperScript, 'watch', '--pid', String(launch.pid + 1), '--log-file', logfile], {
    cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match metadata pid/);
  run(f, ['watch', '--pid', String(launch.pid), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
});

test('detached launcher omits arbitrary secrets from run specifications', t => {
  // #13/#19 keeps credentials out of persisted specs and deletes the spec after runner startup.
  const f = makeFixture(); t.after(f.cleanup);
  const logfile = path.join(f.root, 'spec-check.log');
  const runnerPath = path.join(path.dirname(f.wrapperScript), 'detached-runner.mjs');
  const runnerSource = fs.readFileSync(runnerPath, 'utf8');
  fs.writeFileSync(runnerPath, runnerSource.replace(
    "const RUNNER_PATH = fileURLToPath(import.meta.url);",
    "if (process.argv[2] === '--run-spec') await new Promise(resolve => setTimeout(resolve, 2500));\nconst RUNNER_PATH = fileURLToPath(import.meta.url);"
  ));
  const env = { ...f.env, GITHUB_TOKEN: 'token-fixture', AWS_SECRET_ACCESS_KEY: 'secret-fixture' };
  const launch = spawnSync(process.execPath, [f.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile'], {
    cwd: f.root, env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(launch.status, 0, launch.stderr);
  const specs = path.join(f.env.HOME, '.agents', 'state', 'codex-orchestrator', 'specs');
  const deadline = Date.now() + 2000;
  let files = [];
  while (Date.now() < deadline) {
    files = fs.existsSync(specs) ? fs.readdirSync(specs) : [];
    if (files.length) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  assert.equal(files.length, 1);
  const specText = fs.readFileSync(path.join(specs, files[0]), 'utf8');
  assert.doesNotMatch(specText, /token-fixture|secret-fixture/);
  const spec = JSON.parse(specText);
  if (process.platform === 'win32') assert.ok(spec.env && !Object.hasOwn(spec.env, 'GITHUB_TOKEN'));
  else assert.equal(Object.hasOwn(spec, 'env'), false);
  const deadlineAfterStart = Date.now() + 5000;
  while (Date.now() < deadlineAfterStart && fs.existsSync(path.join(specs, files[0]))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  assert.equal(fs.existsSync(path.join(specs, files[0])), false);
  run(f, ['watch', '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
  const allText = fs.readdirSync(f.root, { recursive: true }).map(file => {
    try { return fs.readFileSync(path.join(f.root, file), 'utf8'); } catch { return ''; }
  }).join('\n');
  assert.doesNotMatch(allText, /token-fixture|secret-fixture/);
  assert.equal(fs.existsSync(specs) ? fs.readdirSync(specs).length : 0, 0);
});

test('reusing a completed log starts and watches a fresh detached run', t => {
  // #14 clears stale exit metadata and offsets before launching a new worker for the same path.
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, "process.stdout.write(JSON.stringify({rawOutput:'fresh output'}));");
  const logfile = path.join(f.root, 'reused.log');
  const first = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile']).stdout);
  run(f, ['watch', '--pid', String(first.pid), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
  fs.writeFileSync(logfile + '.watch.json', JSON.stringify({ offset: 100, pid: first.pid }));
  const second = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile']).stdout);
  const watched = run(f, ['watch', '--pid', String(second.pid), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
  assert.equal(JSON.parse(watched.stdout).status, 'exited');
  assert.match(JSON.parse(watched.stdout).output, /fresh output/);
});

test('an active worker prevents reusing its log path', t => {
  // #14 preserves the log and run metadata while a worker still owns that path.
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, "setTimeout(()=>process.stdout.write(JSON.stringify({rawOutput:'slow'})),5000);");
  const logfile = path.join(f.root, 'active.log');
  const first = JSON.parse(run(f, ['task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile']).stdout);
  const second = spawnSync(process.execPath, [f.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', '--detach', '--log-file', logfile, 'compile'], {
    cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /Log file is already in use by running worker/);
  run(f, ['watch', '--pid', String(first.pid), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
});

test('invalid structured task output includes a bounded excerpt and preserves failure status', t => {
  // #7 preserves useful worker output and a non-zero child code when JSON parsing fails.
  const f = makeFixture(); t.after(f.cleanup);
  fs.writeFileSync(f.companionScript, "process.stdout.write('unstructured task output'); process.exitCode=7;");
  const result = spawnSync(process.execPath, [f.wrapperScript, 'task', '--account', 'sample', '--tier', 'normal', 'compile'], {
    cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 7);
  assert.match(result.stderr, /Could not read structured task output/);
  assert.match(result.stderr, /unstructured task output/);
  assert.match(result.stderr, /orchestratorFailure/);
});

test('legacy detached metadata and combined logs remain watchable', async t => {
  // Self-hosting compatibility keeps old workers watchable without runId, PID creation time, or stdout sidecar.
  const f = makeFixture(); t.after(f.cleanup);
  const logfile = path.join(f.root, 'legacy.log');
  fs.writeFileSync(logfile, 'legacy stderr\n{"rawOutput":"legacy output"}\n');
  fs.writeFileSync(logfile.replace(/\.log$/i, '.meta.json'), JSON.stringify({
    status: 'exited', pid: process.pid + 1000000, childPid: null, logFile: logfile, metaFile: logfile.replace(/\.log$/i, '.meta.json'),
    cwd: f.root, startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), exitCode: 0, signal: null
  }));
  const watched = run(f, ['watch', '--pid', String(process.pid + 1000000), '--log-file', logfile, '--poll-interval-ms', '100', '--json']);
  const payload = JSON.parse(watched.stdout);
  assert.equal(payload.status, 'exited');
  assert.match(payload.output, /legacy output/);
});
