import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

function linuxStat(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return !linux || !['Z', 'X'].includes(linuxStat(pid)?.[0]);
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function getProcessCreationTime(pid) {
  if (!validPid(pid)) return null;
  if (linux) return linuxStat(pid)?.[19] ?? null;
  if (!windows) return null;
  const script = "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid
    + "').CreationDate.ToUniversalTime().ToString('o')";
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000
  });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

export function matchesCreationTime(actual, expected) {
  if (actual == null || expected == null) return false;
  if (String(actual) === String(expected)) return true;
  if (!windows || !/^\d{4}-\d{2}-\d{2}T/.test(actual) || !/^\d{4}-\d{2}-\d{2}T/.test(expected)) return false;
  // CIM timestamps can distinguish processes created within the same millisecond.
  const fractional = value => (String(value).match(/T\d\d:\d\d:\d\d\.(\d+)/)?.[1] ?? '')
    .padEnd(7, '0');
  return Date.parse(actual) === Date.parse(expected) && fractional(actual) === fractional(expected);
}

export function isSameProcessAlive(pid, createdAt) {
  if (!isProcessAlive(pid)) return false;
  if (createdAt == null) return true;
  const actual = getProcessCreationTime(pid);
  // A temporary identity lookup failure cannot establish process death.
  return actual == null ? isProcessAlive(pid) : matchesCreationTime(actual, createdAt);
}

export function terminateProcessTree(pidOrChild, signal = 'SIGTERM') {
  const pid = typeof pidOrChild === 'number' ? pidOrChild : pidOrChild?.pid;
  if (!validPid(pid) || pid === process.pid) return false;
  if (windows) {
    const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 10_000,
      env: { ...process.env, MSYS_NO_PATHCONV: '1' }
    });
    if (result.status === 0) return true;
  } else {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if (error.code !== 'ESRCH') return false;
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function binaryAvailable(cmd) {
  if (typeof cmd !== 'string' || !cmd) return false;
  const explicitPath = /[\\/]/.test(cmd) || path.isAbsolute(cmd);
  const directories = explicitPath ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  const suffixes = windows && !path.extname(cmd)
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  return directories.some(dir => suffixes.some(suffix => {
    const file = explicitPath ? cmd + suffix : path.join(dir.replace(/^"|"$/g, ''), cmd + suffix);
    try {
      fs.accessSync(file, windows ? fs.constants.F_OK : fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }));
}

export function quoteWinArg(value) {
  return '"' + String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}
