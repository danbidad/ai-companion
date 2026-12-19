import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { BIN_PATH, TASK_STATUS } from '../contracts.mjs';
import { acquirePidLock } from '../utils/lock.mjs';
import { getProcessCreationTime, isProcessAlive, isSameProcessAlive, quoteWinArg, terminateProcessTree } from '../utils/process.mjs';
import { resolveHomeDir } from './config.mjs';
import { HOST_SESSION_ENV_KEYS } from './sessions.mjs';
import { readTask, taskDir, updateTaskMeta } from './store.mjs';

const STRIPPED_HOST_SESSION_KEYS = new Set(HOST_SESSION_ENV_KEYS.map(key => key.toUpperCase()));

function filterEnvironment(env) {
  const allow = new Set(String(env.AI_COMPANION_PASSTHROUGH_ENV ?? '')
    .split(/[,\s]+/).filter(Boolean).map(name => name.toUpperCase()));
  const prefix = /^(?:AI_COMPANION|CODEX|CLAUDE|AGY|OPENCODE|COPILOT|COMMAND_CODE)_/;
  const sensitive = /(?:^|_)(?:SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)(?:_|$)/;
  const entries = Object.entries(env).filter(([key, value]) => {
    if (!key || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0')) return false;
    const name = key.toUpperCase();
    if (STRIPPED_HOST_SESSION_KEYS.has(name)) return false;
    return prefix.test(name) || allow.has(name) || (name !== 'DATABASE_URL' && !sensitive.test(name));
  });
  if (process.platform !== 'win32') return Object.fromEntries(entries);

  const windowsEnv = new Map(entries.map(([key, value]) => [key.toUpperCase(), [key, value]]));
  // WMI takes a complete environment block, including Windows loader variables.
  for (const key of ['SystemRoot', 'WINDIR']) {
    if (!windowsEnv.has(key.toUpperCase()) && process.env[key]) {
      windowsEnv.set(key.toUpperCase(), [key, process.env[key]]);
    }
  }
  return Object.fromEntries(windowsEnv.values());
}

function launchWindows(args, cwd, env) {
  const commandLine = [process.execPath, ...args].map(quoteWinArg).join(' ');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$spec = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = [string[]]$spec.environment }',
    '$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = [string]$spec.commandLine; CurrentDirectory = [string]$spec.cwd; ProcessStartupInformation = $startup }',
    '$createdAt = $null',
    'if ($result.ReturnValue -eq 0) { try { $date = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $result.ProcessId)).CreationDate; if ($date) { $createdAt = $date.ToUniversalTime().ToString("o") } } catch {} }',
    'ConvertTo-Json -Compress -InputObject @{ code = [int]$result.ReturnValue; pid = [int]$result.ProcessId; pidCreatedAt = $createdAt }'
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', timeout: 20_000,
    input: JSON.stringify({ commandLine, cwd, environment: Object.entries(env).map(([key, value]) => key + '=' + value) })
  });
  if (result.error) throw new Error('Win32_Process.Create invocation failed: ' + result.error.message, { cause: result.error });
  if (result.status !== 0) throw new Error('Win32_Process.Create launcher failed: ' + result.stderr.trim());
  const launch = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
  if (launch.code !== 0 || !Number.isInteger(launch.pid) || launch.pid <= 0) {
    throw new Error('Win32_Process.Create failed with code ' + launch.code);
  }
  return launch;
}

async function launchPosix(args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return { pid: child.pid, pidCreatedAt: getProcessCreationTime(child.pid) };
}

export async function launchDetachedWorker({
  taskId, runNumber = 1, homeDir, binPath = BIN_PATH, env = process.env
}) {
  homeDir = path.resolve(homeDir ?? resolveHomeDir(env));
  if (!readTask(taskId, { homeDir })) throw new Error('Task not found: ' + taskId);
  const release = await acquirePidLock(path.join(taskDir(homeDir, taskId), 'launch.lock'));
  if (!release) throw new Error('Timed out acquiring launch lock for ' + taskId);
  let launch;
  try {
    const task = readTask(taskId, { homeDir });
    if (task?.status !== TASK_STATUS.STARTING || task.runCount !== runNumber || task.pid) {
      throw new Error('Task run is not waiting for a worker: ' + taskId + ' run ' + runNumber);
    }
    const args = [path.resolve(binPath), '__worker', taskId, '--run', String(runNumber)];
    const workerEnv = filterEnvironment({ ...env, AI_COMPANION_HOME: homeDir });
    const cwd = path.resolve(task.cwd ?? process.cwd());
    launch = process.platform === 'win32'
      ? launchWindows(args, cwd, workerEnv)
      : await launchPosix(args, cwd, workerEnv);
    const { pid, pidCreatedAt } = launch;
    const current = updateTaskMeta(taskId, meta =>
      meta.runCount === runNumber && meta.status === TASK_STATUS.STARTING
        ? { pid, pidCreatedAt }
        : null, { homeDir });
    if (current.runCount !== runNumber || current.status === TASK_STATUS.CANCELLED || current.status === TASK_STATUS.LOST) {
      throw new Error('Task run closed during worker launch: ' + taskId + ' run ' + runNumber);
    }
    return { detached: true, taskId, runNumber, pid, pidCreatedAt };
  } catch (error) {
    if (launch && isProcessAlive(launch.pid)) {
      const actual = getProcessCreationTime(launch.pid);
      if (actual === launch.pidCreatedAt || (launch.pidCreatedAt == null && actual == null)) terminateProcessTree(launch.pid);
    }
    throw error;
  } finally {
    release();
  }
}

export async function launchDetachedKeepAlive({
  taskId, homeDir, binPath = BIN_PATH, env = process.env
}) {
  homeDir = path.resolve(homeDir ?? resolveHomeDir(env));
  const task = readTask(taskId, { homeDir });
  if (!task || !task.keepAlive?.enabled) return { launched: false, reason: 'disabled' };
  if (task.keepAlive.daemonPid && isSameProcessAlive(task.keepAlive.daemonPid, task.keepAlive.daemonPidCreatedAt)) {
    return { launched: false, reason: 'already_running', pid: task.keepAlive.daemonPid };
  }
  const args = [path.resolve(binPath), '__keepalive', taskId];
  const daemonEnv = filterEnvironment({ ...env, AI_COMPANION_HOME: homeDir });
  const cwd = path.resolve(task.cwd ?? process.cwd());
  const launch = process.platform === 'win32'
    ? launchWindows(args, cwd, daemonEnv)
    : await launchPosix(args, cwd, daemonEnv);
  return { launched: true, taskId, pid: launch.pid, pidCreatedAt: launch.pidCreatedAt };
}
