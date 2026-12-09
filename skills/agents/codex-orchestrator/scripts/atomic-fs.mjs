import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
export const stripBom = text => String(text ?? '').replace(/^\uFEFF/, '');
export function isEntrypoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const canonical = p => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  let a = canonical(fileURLToPath(metaUrl)), b = canonical(path.resolve(argv1));
  if (process.platform === 'win32') { a = a.toLowerCase(); b = b.toLowerCase(); }
  return a === b;
}
export function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms)); }
export function atomicWriteFileSync(filePath, content, { mode, maxWaitMs = 2000 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const deadline = Date.now() + maxWaitMs;
  try {
    fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
    let wait = 10;
    while (true) {
      try { fs.renameSync(tmp, filePath); break; }
      catch (error) {
        const remaining = deadline - Date.now();
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || remaining <= 0) throw error;
        sleepSync(Math.min(wait, remaining)); wait = Math.min(150, wait * 2);
      }
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}
export function atomicWriteJsonSync(filePath, data, { compact = false, mode, maxWaitMs = 2000 } = {}) {
  const serialized = compact ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
  atomicWriteFileSync(filePath, serialized, { mode, maxWaitMs });
}
export function signalExitCode(signal, fallback = 1) { const signo = signal ? os.constants.signals?.[signal] : undefined; return Number.isInteger(signo) ? 128 + signo : fallback; }
export function terminateChildTree(childOrPid, signal = 'SIGTERM') {
  const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
    if (result.status === 0) return true;
    try { return typeof childOrPid === 'object' && childOrPid?.kill ? childOrPid.kill(signal) : (process.kill(pid, signal), true); } catch { return false; }
  }
  try { process.kill(-pid, signal); return true; } catch {}
  try { process.kill(pid, signal); return true; } catch { return false; }
}
