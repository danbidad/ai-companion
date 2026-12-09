import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export const stripBom = text => String(text ?? '').replace(/^\uFEFF/, '');

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function unlinkIfPresent(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));
export const sleepSync = ms => Atomics.wait(waitCell, 0, 0, ms);

export function atomicWriteTextSync(filePath, content, { mode, maxWaitMs = 2000 } = {}) {
  ensureDirSync(path.dirname(filePath));
  const temp = filePath + '.' + randomUUID() + '.tmp';
  const deadline = Date.now() + maxWaitMs;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode, flag: 'wx', flush: true });
    let backoff = 10;
    for (;;) {
      try {
        fs.renameSync(temp, filePath);
        return;
      } catch (error) {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        sleepSync(Math.min(remaining, backoff));
        backoff = Math.min(backoff * 2, 150);
      }
    }
  } finally {
    unlinkIfPresent(temp);
  }
}

export function atomicWriteJsonSync(filePath, data, { compact = false, ...options } = {}) {
  const json = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  if (json === undefined) throw new TypeError('Value cannot be serialized as JSON.');
  atomicWriteTextSync(filePath, compact ? json : json + '\n', options);
}

export function signalExitCode(signal, fallback = 1) {
  const number = os.constants.signals[signal];
  return Number.isInteger(number) ? 128 + number : fallback;
}
