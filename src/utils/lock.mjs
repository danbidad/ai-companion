import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureDirSync, sleepSync, unlinkIfPresent } from './fs.mjs';
import { isProcessAlive } from './process.mjs';

const staleMs = 60_000;
const transient = new Set(['ENOENT', 'EPERM', 'EACCES', 'EBUSY']);

function snapshot(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    return { owner: fs.readFileSync(fd, 'utf8'), mtimeMs: stat.mtimeMs, ino: stat.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function claim(lockPath, owner) {
  try {
    fs.writeFileSync(lockPath, owner, { flag: 'wx' });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        if (snapshot(lockPath).owner === owner) unlinkIfPresent(lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }

  try {
    const observed = snapshot(lockPath);
    const ownerText = observed.owner.trim();
    const pid = Number(ownerText.split(/\s+/)[0]);
    const age = Date.now() - observed.mtimeMs;
    // A contender can see the file between its exclusive open and first write.
    if ((!ownerText && age < 100) || (age <= staleMs && isProcessAlive(pid))) return null;

    const movedPath = lockPath + '.stale-' + randomUUID();
    fs.renameSync(lockPath, movedPath);
    try {
      const moved = snapshot(movedPath);
      if (moved.owner !== observed.owner || moved.ino !== observed.ino || moved.mtimeMs !== observed.mtimeMs) {
        // Restore a newer lock without overwriting a contender that already owns the path.
        try {
          fs.linkSync(movedPath, lockPath);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    } finally {
      unlinkIfPresent(movedPath);
    }
  } catch (error) {
    if (!transient.has(error.code)) throw error;
  }
  return null;
}

function attemptLock(lockPath) {
  ensureDirSync(path.dirname(lockPath));
  const owner = process.pid + ' ' + randomUUID();
  return () => claim(lockPath, owner);
}

export async function acquirePidLock(lockPath, timeoutMs = 5000) {
  const attempt = attemptLock(lockPath);
  const deadline = Date.now() + timeoutMs;
  do {
    const release = attempt();
    if (release) return release;
    if (Date.now() >= deadline) return null;
    await delay(Math.min(25, Math.max(0, deadline - Date.now())));
  } while (true);
}

export function acquirePidLockSync(lockPath, timeoutMs = 5000) {
  const attempt = attemptLock(lockPath);
  const deadline = Date.now() + timeoutMs;
  do {
    const release = attempt();
    if (release) return release;
    if (Date.now() >= deadline) return null;
    sleepSync(Math.min(25, Math.max(0, deadline - Date.now())));
  } while (true);
}
