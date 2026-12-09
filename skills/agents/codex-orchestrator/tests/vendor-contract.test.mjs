import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveWorkspaceStateDir } from '../scripts/task-identity.mjs';
import { resolveStateDir } from '../vendor/codex-companion/scripts/lib/state.mjs';
import { acquirePidLock } from '../scripts/running-tasks.mjs';
import { acquirePidLockAsync } from '../vendor/codex-companion/scripts/lib/lockfile.mjs';
import { stripBom, isEntrypoint, atomicWriteJsonSync, signalExitCode } from '../scripts/atomic-fs.mjs';
import { companionOption, parseCompanionOptions } from '../scripts/cli-options.mjs';

test('workspace paths match vendor for plain and git directories', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 const old = process.env.CLAUDE_PLUGIN_DATA; process.env.CLAUDE_PLUGIN_DATA = dir;
 try {
  const plain = path.join(dir, 'plain'), repo = path.join(dir, 'repo'), sub = path.join(repo, 'sub'); fs.mkdirSync(plain); fs.mkdirSync(sub, { recursive: true });
  assert.equal(spawnSync('git', ['init', repo]).status, 0);
  for (const cwd of [plain, sub]) assert.equal(resolveWorkspaceStateDir(dir, cwd), resolveStateDir(cwd));
 } finally { if (old === undefined) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA = old; }
});
test('lock implementations respect each other and recover stale locks', async t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); const lock = path.join(dir, 'lock');
 let release = await acquirePidLock(lock); assert.equal(await acquirePidLockAsync(lock, { timeoutMs: 10 }), null); release();
 release = await acquirePidLockAsync(lock, { timeoutMs: 100 }); assert.equal(await acquirePidLock(lock, 10), null); release();
 fs.writeFileSync(lock, String(process.pid)); const old = new Date(Date.now() - 61000); fs.utimesSync(lock, old, old);
 release = await acquirePidLockAsync(lock, { timeoutMs: 1000 }); assert.ok(release); release();
 fs.writeFileSync(lock, String(process.pid)); fs.utimesSync(lock, old, old); release = await acquirePidLock(lock); assert.ok(release); release();
});
test('atomic helpers and option parsing', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helpers-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 const file = path.join(dir, 'data.json'); atomicWriteJsonSync(file, { a: 1 }); assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
 assert.equal(stripBom('\ufeffabc'), 'abc'); assert.equal(signalExitCode('SIGTERM'), 128 + os.constants.signals.SIGTERM); assert.equal(signalExitCode('unknown'), 1);
 const target = path.join(dir, 'target'); const link = path.join(dir, 'link'); fs.mkdirSync(target); fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
 assert.equal(isEntrypoint(pathToFileURL(path.join(target, 'missing')).href, path.join(target, 'missing')), true);
 fs.writeFileSync(path.join(target, 'script'), ''); assert.equal(isEntrypoint(pathToFileURL(path.join(target, 'script')).href, path.join(link, 'script')), true);
 assert.equal(companionOption('task', '--model=a=b').value, 'a=b');
 const parsed = parseCompanionOptions('task', ['task', '--model=a=b', '--json=false', '--effort', 'high']); assert.equal(parsed.values.model, 'a=b'); assert.equal(parsed.values.effort, 'high'); assert.equal(parsed.booleans.json, false);
});
