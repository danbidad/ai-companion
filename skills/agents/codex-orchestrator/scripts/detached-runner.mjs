#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { atomicWriteJsonSync, isEntrypoint, signalExitCode, stripBom, terminateChildTree } from './atomic-fs.mjs';
import { acquirePidLock } from './running-tasks.mjs';

const RUNNER_PATH = fileURLToPath(import.meta.url);
const DIAGNOSTIC_PREFIX = /^(?:\{"orchestrator|codex-orchestrator:)/;

export function defaultLogFile(prefix = 'codex-task') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(os.tmpdir(), `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.log`);
}

export function deriveMetaFile(logFile) {
  return /\.log$/i.test(logFile)
    ? logFile.replace(/\.log$/i, '.meta.json')
    : `${logFile}.meta.json`;
}

export function deriveWatchStateFile(logFile) {
  return `${logFile}.watch.json`;
}

function classifyWakeAlert(line) {
  let parsed;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.orchestratorWarning) {
    return {
      kind: 'warning',
      type: parsed.orchestratorWarning.type ?? 'warning',
      event: parsed,
      line
    };
  }
  if (parsed.orchestratorProgress?.report?.sequence === 1) {
    return {
      kind: 'initial_report',
      type: 'initial_report',
      text: parsed.orchestratorProgress.report.text ?? '',
      event: parsed,
      line
    };
  }
  return null;
}

export function deriveStdoutFile(logFile) {
  return /\.log$/i.test(logFile) ? logFile.replace(/\.log$/i, '.stdout.log') : logFile + '.stdout.log';
}

export function deriveExitFile(logFile) {
  return /\.log$/i.test(logFile) ? logFile.replace(/\.log$/i, '.exit.json') : logFile + '.exit.json';
}

function readJsonSafe(filePath) {
  try { return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8'))); }
  catch { return null; }
}

function unlinkIfPresent(filePath) {
  try { fs.unlinkSync(filePath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function isProcessAlive(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return false;
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function quoteWinArg(value) {
  const str = String(value);
  return '"' + str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

function powershell(script) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000
  });
}

function getProcessCreationTime(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const result = powershell("(Get-CimInstance Win32_Process -Filter 'ProcessId = " + Number(pid) + "').CreationDate.ToUniversalTime().ToString('o')");
      return result.status === 0 ? stripBom(result.stdout).trim() || null : null;
    }
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/' + Number(pid) + '/stat', 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19] ?? null;
    }
  } catch { /* Process no longer available. */ }
  return null;
}

function matchesCreationTime(actual, expected) {
  if (actual === null) return true;
  return process.platform === 'win32'
    ? Math.abs(Date.parse(actual) - Date.parse(expected)) <= 2000
    : actual === expected;
}

function isSameProcessAlive(pid, createdAt) {
  return isProcessAlive(pid) && (!createdAt || matchesCreationTime(getProcessCreationTime(pid), createdAt));
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

function spawnDetachedWindows(commandLine, cwd) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$cmd = '" + escapePsSingleQuoted(commandLine) + "'",
    "$cwd = '" + escapePsSingleQuoted(cwd) + "'",
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $cwd; ProcessStartupInformation = $startup }',
    '$createdAt = $null',
    'if ($res.ReturnValue -eq 0) { try { $date = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $res.ProcessId) -ErrorAction SilentlyContinue).CreationDate; if ($date) { $createdAt = $date.ToUniversalTime().ToString("o") } } catch {} }',
    'ConvertTo-Json -Compress -InputObject @{ returnValue = [int]$res.ReturnValue; pid = [int]$res.ProcessId; createdAt = $createdAt }'
  ].join('; ');
  const result = powershell(script);
  if (result.error) {
    const error = new Error('Failed to invoke WMI launcher: ' + result.error.message);
    if (result.error.code === 'ETIMEDOUT') error.launchUncertain = true;
    throw error;
  }
  if (result.status !== 0) {
    throw new Error('WMI launcher failed (exit ' + result.status + '): ' + (result.stderr || result.stdout || '').trim());
  }
  const parsed = JSON.parse(stripBom(result.stdout).trim());
  if (parsed.returnValue !== 0 || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    throw new Error('Win32_Process.Create failed with returnValue=' + parsed.returnValue + ', pid=' + parsed.pid);
  }
  return parsed;
}

async function spawnDetachedPosix(args, cwd, filteredEnv) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...filteredEnv },
    detached: true,
    stdio: 'ignore'
  });
  await once(child, 'spawn');
  child.unref();
  return { pid: child.pid, createdAt: getProcessCreationTime(child.pid) };
}

const DETACHED_ENV_KEYS = new Set([
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'TMPDIR', 'PATH',
  'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SHELL', 'LANG', 'TERM', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'MSYS_NO_PATHCONV', 'MSYS2_ARG_CONV_EXCL'
]);

function filterDetachedEnv(env) {
  const extra = new Set((env.CODEX_ORCHESTRATOR_PASSTHROUGH_ENV ?? '').toUpperCase().split(',').map(key => key.trim()));
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = key.toUpperCase();
    if (name === 'DATABASE_URL' || /_(?:SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)$/.test(name)) return false;
    return DETACHED_ENV_KEYS.has(name) || /^(?:CODEX_|CLAUDE_|LC_)/.test(name) || extra.has(name);
  }));
}

async function lockMetadata(metaFile) {
  const release = await acquirePidLock(metaFile + '.lock', 30000);
  if (!release) throw new Error('Timed out acquiring detached metadata lock: ' + metaFile);
  return release;
}

export async function launchDetachedTask({ wrapper, argv, cwd, logFile, metaFile, env = process.env, specDir, stateRoot }) {
  const resolvedWrapper = path.resolve(wrapper);
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resolvedLog = path.resolve(logFile || defaultLogFile());
  const resolvedMeta = path.resolve(metaFile || deriveMetaFile(resolvedLog));
  const resolvedStdout = deriveStdoutFile(resolvedLog);
  const resolvedExit = deriveExitFile(resolvedLog);
  const runId = randomUUID();
  const specFile = path.resolve(specDir ?? path.join(stateRoot ?? path.dirname(resolvedMeta), 'specs'), runId + '.spec.json');
  const filteredEnv = filterDetachedEnv(env);
  const windows = process.platform === 'win32';

  fs.mkdirSync(path.dirname(resolvedLog), { recursive: true });
  fs.mkdirSync(path.dirname(resolvedMeta), { recursive: true });
  const release = await lockMetadata(resolvedMeta);
  let pid;
  try {
    const existing = readJsonSafe(resolvedMeta);
    if (existing && ['starting', 'running'].includes(existing.status) &&
        (isSameProcessAlive(existing.pid, existing.pidCreatedAt) || isProcessAlive(existing.childPid))) {
      throw new Error('Log file is already in use by running worker pid=' + existing.pid + ': ' + resolvedLog);
    }

    fs.writeFileSync(resolvedLog, '', 'utf8');
    fs.writeFileSync(resolvedStdout, '', 'utf8');
    unlinkIfPresent(deriveWatchStateFile(resolvedLog));
    unlinkIfPresent(resolvedExit);
    const initial = {
      runId, status: 'starting', pid: null, pidCreatedAt: null, childPid: null,
      logFile: resolvedLog, stdoutFile: resolvedStdout, metaFile: resolvedMeta, exitFile: resolvedExit,
      cwd: resolvedCwd, startedAt: new Date().toISOString(), completedAt: null, exitCode: null, signal: null
    };
    atomicWriteJsonSync(resolvedMeta, initial);

    try {
      atomicWriteJsonSync(specFile, { ...initial, wrapper: resolvedWrapper, argv, env: windows ? filteredEnv : undefined }, { mode: 0o600 });
      const args = [RUNNER_PATH, '--run-spec', specFile, '--log-file', resolvedLog, '--meta-file', resolvedMeta];
      const launched = windows
        ? spawnDetachedWindows([process.execPath, ...args].map(quoteWinArg).join(' '), resolvedCwd)
        : await spawnDetachedPosix(args, resolvedCwd, filteredEnv);
      pid = launched.pid;
      const current = readJsonSafe(resolvedMeta);
      if (current?.runId === runId && current.status === 'starting') {
        atomicWriteJsonSync(resolvedMeta, { ...current, pid, pidCreatedAt: launched.createdAt ?? null });
      }
    } catch (error) {
      if (pid || error.launchUncertain) {
        atomicWriteJsonSync(resolvedMeta, { ...initial, launchUncertain: true, pid: pid ?? null });
      } else {
        unlinkIfPresent(specFile);
        atomicWriteJsonSync(resolvedMeta, {
          ...initial, status: 'exited', completedAt: new Date().toISOString(), exitCode: 1, error: error.message
        });
      }
      throw error;
    }
  } finally {
    release();
  }

  const watchCommand = 'node ' + quoteWinArg(resolvedWrapper) + ' watch --pid ' + pid + ' --log-file ' + quoteWinArg(resolvedLog);
  return {
    detached: true, pid, logFile: resolvedLog, stdoutFile: resolvedStdout, metaFile: resolvedMeta,
    watchCommand, watchAlertCommand: watchCommand + ' --wake-on-alert'
  };
}

function recordExit(state) {
  // Attempt both writes even if one path is temporarily inaccessible.
  try { atomicWriteJsonSync(state.exitFile, state); }
  finally { atomicWriteJsonSync(state.metaFile, state); }
}

async function runDetachedSpec(specFile, fallbackLog, fallbackMeta) {
  let spec;
  try {
    const raw = fs.readFileSync(specFile, 'utf8');
    try { fs.unlinkSync(specFile); } catch { /* Best effort. */ }
    spec = JSON.parse(stripBom(raw));
    if (!spec?.wrapper || !spec.cwd || !Array.isArray(spec.argv) || !spec.logFile || !spec.metaFile) {
      throw new Error('Invalid detached run specification.');
    }
  } catch (error) {
    if (!fallbackLog || !fallbackMeta) throw error;
    const release = await lockMetadata(fallbackMeta);
    try {
      const current = readJsonSafe(fallbackMeta) ?? {};
      // Launcher-generated spec names carry the run ID even if their contents are unreadable.
      const specRunId = /^([\da-f-]{36})\.spec\.json$/i.exec(path.basename(specFile))?.[1];
      if (specRunId && current.runId && specRunId !== current.runId) throw error;
      const state = {
        ...current, status: 'exited', pid: process.pid, logFile: fallbackLog, metaFile: fallbackMeta,
        stdoutFile: deriveStdoutFile(fallbackLog), exitFile: deriveExitFile(fallbackLog),
        completedAt: new Date().toISOString(), exitCode: 1, signal: null, error: error.message
      };
      try { fs.appendFileSync(fallbackLog, 'codex-orchestrator: Could not read detached run specification: ' + error.message + '\n'); }
      finally { recordExit(state); }
    } finally { release(); }
    process.exitCode = 1;
    return;
  }

  const { wrapper, cwd, argv, logFile, metaFile, env, runId } = spec;
  const stdoutFile = spec.stdoutFile ?? deriveStdoutFile(logFile);
  const exitFile = spec.exitFile ?? deriveExitFile(logFile);
  let child;
  let spawnError;
  let requestedSignal;
  const signalHandlers = ['SIGINT', 'SIGTERM'].map(signal => [signal, () => {
    requestedSignal ??= signal;
    if (child?.exitCode === null) terminateChildTree(child, signal);
  }]);
  for (const [signal, handler] of signalHandlers) process.on(signal, handler);

  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  const stdoutStream = fs.createWriteStream(stdoutFile, { flags: 'a' });
  const streamResults = Promise.allSettled([finished(logStream), finished(stdoutStream)]);
  let state;
  let code;
  let signal;
  let runnerError;
  try {
    const release = await lockMetadata(metaFile);
    try {
      const current = readJsonSafe(metaFile);
      if (runId && current?.runId !== runId) throw new Error('Detached run metadata was replaced before startup.');
      state = {
        runId, status: 'running', pid: process.pid,
        pidCreatedAt: current?.pidCreatedAt ?? getProcessCreationTime(process.pid),
        childPid: null, logFile, stdoutFile, metaFile, exitFile, cwd,
        startedAt: spec.startedAt ?? current?.startedAt ?? new Date().toISOString(),
        completedAt: null, exitCode: null, signal: null
      };
      try {
        if (!requestedSignal) {
          child = spawn(process.execPath, [wrapper, ...argv], {
            cwd,
            env: { ...process.env, ...env },
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
          });
          child.on('error', error => { spawnError = error; });
          child.stdout.pipe(stdoutStream, { end: false });
          child.stderr.pipe(logStream, { end: false });
          state.childPid = child.pid ?? null;
        }
      } catch (error) { spawnError = error; }
      atomicWriteJsonSync(metaFile, state);
    } finally { release(); }
    if (child) {
      // close fires after both pipes have delivered their final bytes, including on spawn failure.
      [code, signal] = await new Promise(resolve => child.once('close', (...result) => resolve(result)));
    }
  } catch (error) {
    if (child?.exitCode === null) terminateChildTree(child);
    if (!state) throw error;
    runnerError = error;
  } finally {
    if (runnerError) logStream.write('codex-orchestrator: Detached runner error: ' + runnerError.message + '\n');
    if (spawnError) logStream.write('codex-orchestrator: Failed to start worker: ' + spawnError.message + '\n');
    logStream.end();
    stdoutStream.end();
    const results = await streamResults;
    spawnError ??= results.find(result => result.status === 'rejected')?.reason;
    for (const [name, handler] of signalHandlers) process.removeListener(name, handler);
  }
  signal ??= requestedSignal;
  const error = runnerError ?? spawnError;
  const exitCode = code === 0 && error ? 1 : (code ?? signalExitCode(signal, 1));
  recordExit({
    ...state, status: 'exited', completedAt: new Date().toISOString(),
    exitCode, signal: signal ?? null,
    ...(error ? { error: error.message } : {})
  });
  process.exitCode = exitCode;
}

function splitLogContent(text) {
  const lines = text.split(/\r?\n/);
  const events = [];
  const bodyLines = [];
  for (const line of lines) {
    if (DIAGNOSTIC_PREFIX.test(line)) {
      events.push(line);
    } else {
      bodyLines.push(line);
    }
  }
  const output = bodyLines.join('\n').trim();
  return { events, output };
}

export async function watchDetachedTask({
  pid,
  logFile,
  metaFile,
  pollIntervalMs = 1000,
  timeoutMs = 0,
  silenceTimeoutMs = 600000,
  wakeOnAlert = false,
  wrapper = null,
  json = false,
  onDiagnostic = line => process.stderr.write(`${line}\n`)
}) {
  const resolvedLog = path.resolve(logFile);
  const resolvedMeta = path.resolve(metaFile || deriveMetaFile(resolvedLog));
  const watchStateFile = deriveWatchStateFile(resolvedLog);
  let meta = readJsonSafe(resolvedMeta);
  if (pid !== undefined && Number.isInteger(meta?.pid) && meta.pid > 0 && meta.pid !== Number(pid)) {
    throw new Error('watch --pid (' + pid + ') does not match metadata pid (' + meta.pid + ') for ' + resolvedLog + '.');
  }
  const resolvedExit = meta?.exitFile || deriveExitFile(resolvedLog);
  const backup = !meta ? readJsonSafe(resolvedExit) : null;
  const targetPid = Number(pid ?? meta?.pid ?? backup?.pid);
  const resolvedStdout = meta?.stdoutFile || backup?.stdoutFile || deriveStdoutFile(resolvedLog);
  const runId = meta?.runId ?? backup?.runId ?? null;
  const readCompletion = () => {
    const exitData = readJsonSafe(resolvedExit);
    meta = readJsonSafe(resolvedMeta);
    if (runId && meta?.runId && meta.runId !== runId) {
      throw new Error('Detached run changed while watching: ' + resolvedLog);
    }
    const expected = meta?.runId ?? runId;
    if (exitData?.status === 'exited' && !(expected && exitData.runId && exitData.runId !== expected)) return exitData;
    return meta?.status === 'exited' ? meta : null;
  };
  if (!Number.isInteger(targetPid) || targetPid <= 0) {
    throw new Error('watch requires a valid --pid or a metadata file containing pid.');
  }

  const interval = Math.max(100, Number(pollIntervalMs) || 1000);
  const maxWait = Number(timeoutMs) || 0;
  const silenceLimit = Number.isFinite(Number(silenceTimeoutMs)) ? Math.max(0, Number(silenceTimeoutMs)) : 600000;
  const deadline = maxWait > 0 ? Date.now() + maxWait : Infinity;

  let offset = 0;
  if (wakeOnAlert) {
    const saved = readJsonSafe(watchStateFile);
    if (Number.isInteger(saved?.offset) && saved.offset > 0 && saved.pid === targetPid &&
        !(runId && saved.runId && saved.runId !== runId)) {
      try {
        const size = fs.existsSync(resolvedLog) ? fs.statSync(resolvedLog).size : 0;
        offset = saved.offset <= size ? saved.offset : 0;
      } catch { offset = 0; }
    }
  }
  let pending = Buffer.alloc(0);
  let lastPidCheck = -Infinity;
  let reuseDetected = false;
  let lastActivityAt = Date.now();
  const triggeredAlerts = [];

  const saveWatchOffset = () => {
    if (!wakeOnAlert) return;
    const committedOffset = Math.max(0, offset - pending.length);
    try {
      atomicWriteJsonSync(watchStateFile, {
        runId: meta?.runId ?? null,
        offset: committedOffset,
        pid: targetPid,
        logFile: resolvedLog,
        updatedAt: new Date().toISOString()
      });
    } catch { /* best effort */ }
  };

  const processLine = line => {
    if (!DIAGNOSTIC_PREFIX.test(line)) return;
    onDiagnostic(line);
    if (wakeOnAlert) {
      const alert = classifyWakeAlert(line);
      if (alert) triggeredAlerts.push(alert);
    }
  };

  const flushNewLogLines = () => {
    if (!fs.existsSync(resolvedLog)) return;
    let stat;
    try { stat = fs.statSync(resolvedLog); } catch { return; }
    if (stat.size <= offset) return;
    const fd = fs.openSync(resolvedLog, 'r');
    try {
      const length = stat.size - offset;
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, offset);
      if (read <= 0) return;
      offset += read;
      lastActivityAt = Date.now();
      pending = Buffer.concat([pending, buf.subarray(0, read)]);
      let nl;
      while ((nl = pending.indexOf(0x0A)) >= 0) {
        const end = nl > 0 && pending[nl - 1] === 0x0D ? nl - 1 : nl;
        processLine(pending.subarray(0, end).toString('utf8'));
        pending = pending.subarray(nl + 1);
      }
      saveWatchOffset();
    } finally {
      fs.closeSync(fd);
    }
  };

  const buildResumeWatchCommand = () => {
    const script = wrapper ? path.resolve(wrapper) : (process.argv[1] ? path.resolve(process.argv[1]) : null);
    const parts = [
      'node',
      script ? quoteWinArg(script) : 'companion.mjs',
      'watch',
      '--pid', String(targetPid),
      '--log-file', quoteWinArg(resolvedLog),
      ...(metaFile ? ['--meta-file', quoteWinArg(resolvedMeta)] : []),
      ...(wakeOnAlert ? ['--wake-on-alert'] : []),
      ...(silenceLimit !== 600000 ? ['--silence-timeout-ms', String(silenceLimit)] : [])
    ];
    return parts.join(' ');
  };

  let finalMeta = null;
  let timedOut = false;
  let alertWake = false;

  while (true) {
    finalMeta = readCompletion();
    flushNewLogLines();
    if (finalMeta) break;
    const nowMs = Date.now();
    const silent = silenceLimit > 0 && nowMs - lastActivityAt >= silenceLimit;
    if (meta?.pidCreatedAt && (lastPidCheck === -Infinity ||
        (nowMs - lastActivityAt >= 30000 && nowMs - lastPidCheck >= 30000) || silent)) {
      reuseDetected = !matchesCreationTime(getProcessCreationTime(targetPid), meta.pidCreatedAt);
      lastPidCheck = Date.now();
    }
    const alive = !reuseDetected && (isProcessAlive(targetPid) || isProcessAlive(meta?.childPid));
    if (!alive) {
      await delay(300);
      const recheck = readCompletion();
      flushNewLogLines();
      if (recheck) {
        finalMeta = recheck;
      } else {
        finalMeta = {
          ...(meta ?? {}),
          status: 'lost',
          pid: targetPid,
          logFile: resolvedLog,
          metaFile: resolvedMeta,
          exitCode: 1
        };
      }
      break;
    }
    if (wakeOnAlert && triggeredAlerts.length > 0) {
      alertWake = true;
      finalMeta = {
        ...(meta ?? {}),
        status: 'alert',
        pid: targetPid,
        logFile: resolvedLog,
        metaFile: resolvedMeta,
        exitCode: 0
      };
      break;
    }
    if (silent) {
      const silentMs = nowMs - lastActivityAt;
      const silenceWarning = {
        orchestratorWarning: {
          type: 'watch_silence',
          silentMs,
          thresholdMs: silenceLimit,
          pid: targetPid,
          childPid: meta?.childPid ?? null,
          logFile: resolvedLog,
          timestamp: new Date(nowMs).toISOString(),
          message: `No log output observed for ${Math.round(silentMs / 1000)}s; worker may be hung.`
        }
      };
      const warningLine = JSON.stringify(silenceWarning);
      onDiagnostic(warningLine);
      lastActivityAt = nowMs;
      if (wakeOnAlert) {
        triggeredAlerts.push({
          kind: 'silence_timeout',
          type: 'watch_silence',
          silentMs,
          thresholdMs: silenceLimit,
          event: silenceWarning,
          line: warningLine
        });
        saveWatchOffset();
        alertWake = true;
        finalMeta = {
          ...(meta ?? {}),
          status: 'alert',
          pid: targetPid,
          logFile: resolvedLog,
          metaFile: resolvedMeta,
          exitCode: 0
        };
        break;
      }
    }
    if (nowMs >= deadline) {
      timedOut = true;
      finalMeta = {
        ...(meta ?? {}),
        status: 'running',
        pid: targetPid,
        logFile: resolvedLog,
        metaFile: resolvedMeta,
        exitCode: null
      };
      break;
    }
    const nextSilence = silenceLimit > 0 ? Math.max(50, silenceLimit - (Date.now() - lastActivityAt)) : Infinity;
    await delay(Math.min(interval, Math.max(50, deadline - Date.now()), nextSilence));
  }

  if (alertWake) {
    saveWatchOffset();
    const resumeWatchCommand = buildResumeWatchCommand();
    const payload = {
      status: 'alert',
      pid: targetPid,
      childPid: finalMeta.childPid ?? null,
      exitCode: 0,
      logFile: resolvedLog,
      metaFile: resolvedMeta,
      watchStateFile,
      stdoutFile: resolvedStdout,
      startedAt: finalMeta.startedAt ?? null,
      alerts: triggeredAlerts,
      resumeWatchCommand
    };
    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`[WATCH ALERT] worker pid=${targetPid} is still running\n`);
      for (const alert of triggeredAlerts) {
        if (alert.kind === 'initial_report') {
          process.stdout.write(`- initial_report: ${alert.text}\n`);
        } else if (alert.kind === 'silence_timeout') {
          process.stdout.write(`- silence_timeout (${Math.round(alert.silentMs / 1000)}s without log output): ${alert.line}\n`);
        } else {
          process.stdout.write(`- warning (${alert.type}): ${alert.line}\n`);
        }
      }
      process.stdout.write(`Resume watching if still healthy: ${resumeWatchCommand}\n`);
    }
    return { payload, exitCode: 0 };
  }

  flushNewLogLines();
  if (!timedOut && pending.length) {
    const lastLine = pending.toString('utf8').replace(/\r$/, '');
    if (DIAGNOSTIC_PREFIX.test(lastLine)) onDiagnostic(lastLine);
  }

  if (!timedOut) {
    try { if (fs.existsSync(watchStateFile)) fs.unlinkSync(watchStateFile); } catch { /* ignore */ }
  }

  const fullLog = fs.existsSync(resolvedLog) ? fs.readFileSync(resolvedLog, 'utf8') : '';
  const { events, output: legacyOutput } = splitLogContent(fullLog);
  const rawOutputText = fs.existsSync(resolvedStdout) ? fs.readFileSync(resolvedStdout, 'utf8') : legacyOutput;
  const output = rawOutputText.trim();
  let parsedResult;
  if (output.startsWith('{') || output.startsWith('[')) {
    try { parsedResult = JSON.parse(output); } catch { /* Plain text output. */ }
  }
  const maxPreview = 262144;
  const truncated = output.length > maxPreview;
  const outputPreview = output.slice(0, maxPreview);

  const payload = {
    status: timedOut ? 'timeout' : finalMeta.status,
    pid: targetPid,
    childPid: finalMeta.childPid ?? null,
    exitCode: timedOut ? null : (finalMeta.exitCode ?? 1),
    logFile: resolvedLog,
    metaFile: resolvedMeta,
    startedAt: finalMeta.startedAt ?? null,
    completedAt: finalMeta.completedAt ?? null,
    stdoutFile: resolvedStdout,
    output: outputPreview,
    ...(parsedResult !== undefined ? { result: parsedResult } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
    eventsCount: events.length
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    if (parsedResult !== undefined) {
      process.stdout.write(output + '\n');
    } else {
      if (outputPreview) process.stdout.write(outputPreview + '\n');
      if (truncated) process.stdout.write('\n[output truncated; full output: ' + (fs.existsSync(resolvedStdout) ? resolvedStdout : resolvedLog) + ']\n');
    }
    if (timedOut) {
      const destination = parsedResult === undefined ? process.stdout : process.stderr;
      destination.write('[watch timed out; worker pid=' + targetPid + ' still running; log: ' + resolvedLog + ']\n');
    }
    else if (finalMeta.status === 'lost') process.stderr.write(`codex-orchestrator: Detached worker pid=${targetPid} ended unexpectedly without exit metadata. Check log: ${resolvedLog}\n`);
  }

  return {
    payload,
    exitCode: timedOut ? 0 : (finalMeta.exitCode ?? 1)
  };
}

if (isEntrypoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--run-spec' && args[1]) {
    const options = new Map();
    for (let i = 2; i + 1 < args.length; i += 2) options.set(args[i], args[i + 1]);
    runDetachedSpec(args[1], options.get('--log-file'), options.get('--meta-file')).catch(error => {
      console.error(`codex-orchestrator: detached runner error: ${error.message}`);
      process.exitCode = 1;
    });
  } else {
    console.error('Usage: node detached-runner.mjs --run-spec <spec-file> [--log-file <path> --meta-file <path>]');
    process.exitCode = 1;
  }
}
