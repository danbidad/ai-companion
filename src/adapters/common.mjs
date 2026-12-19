import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { FAILURE_TYPES, SANDBOX_MODES } from '../contracts.mjs';
import { quoteWinArg } from '../utils/process.mjs';

const windows = process.platform === 'win32';
const grouped = new WeakSet();

export function classifyCommonFailure({ message, code, httpStatus, rawInfo, rawLog } = {}) {
  const diagnostic = [code, message, infoText(rawInfo), rawLog].join(' ');
  let type = FAILURE_TYPES.WORKER_FAILED;
  if (/usage[_ -]?(?:limit|cap)|(?:insufficient|exceeded|exhausted)[_ -]quota|quota[_ -]?(?:exceeded|exhausted|limit|depleted)|out of (?:credits|quota)|credit balance is too low|(?:hit|reached|exceeded) (?:your |the )?(?:(?:daily|weekly|monthly|session|5-hour) )?limit|\b(?:usage|quota)\b.{0,30}\b(?:exceeded|exhausted)\b/i.test(diagnostic)) {
    type = FAILURE_TYPES.USAGE_LIMIT;
  } else if ([401, 403].includes(Number(httpStatus)) || /\b(?:401|403|unauthenticated|unauthorized|forbidden)\b|auth(?:entication)?[_ -]?(?:error|failed|required)|not logged in|(?:log|sign) in (?:first|again)|please (?:run )?\/?login|invalid[_ -]?(?:api[_ -]?key|credentials|token)|token (?:has )?expired/i.test(diagnostic)) {
    type = FAILURE_TYPES.AUTH_ERROR;
  } else if (Number(httpStatus) === 429 || /\b429\b|rate[_ -]?limit|too many requests|resource[_ -]exhausted|throttl/i.test(diagnostic)) {
    type = FAILURE_TYPES.RATE_LIMIT;
  }
  const usageLimit = type === FAILURE_TYPES.USAGE_LIMIT;
  const retryable = type === FAILURE_TYPES.RATE_LIMIT;
  const action = usageLimit ? 'retry_with_other_account' : 'report_to_orchestrator';
  return { type, usageLimit, retryable, action, ...(message && { message }) };
}

function infoText(info) {
  if (typeof info === 'string') return info;
  try { return JSON.stringify(info); } catch { return ''; }
}

function executable(file) {
  try {
    accessSync(file, windows ? constants.F_OK : constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveBinary(command, { env = process.env, cwd = process.cwd(), accept = () => true } = {}) {
  const paths = Object.keys(env).filter(key => key.toUpperCase() === 'PATH');
  const searchPath = env[paths.at(-1)] ?? '';
  const extensions = windows && !/\.(?:exe|com|cmd|bat|ps1)$/i.test(command)
    ? ['.exe', '.com', '.cmd', '.bat', '.ps1']
    : [''];
  const dirs = /[\\/]/.test(command) ? [cwd] : searchPath.split(path.delimiter);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const file = path.resolve(cwd, dir.replace(/^"|"$/g, ''), command + ext);
      if (accept(file) && executable(file)) return file;
    }
  }
  return null;
}

function invocation(command, args, options) {
  const file = resolveBinary(command, options) ?? command;
  if (!windows || !/\.(?:ps1|cmd|bat)$/i.test(file)) return [file, args, {}];

  // Standard npm shims name their entry point relative to the shim. Calling
  // it directly preserves literal quotes, newlines and shell syntax in prompts.
  const script = readFileSync(file, 'utf8');
  const target = /"(?:%dp0%[\\/]?|\$basedir[\\/])(\.\.?[\\/][^"\r\n]+|node_modules[\\/][^"\r\n]+)"\s+(?:%\*|\$args)/i.exec(script)?.[1];
  if (target && (script.includes('GOTO start') || script.startsWith('#!/usr/bin/env pwsh'))) {
    const entry = path.resolve(path.dirname(file), target);
    if (executable(entry)) {
      if (/\.exe$/i.test(entry)) return [entry, args, {}];
      const localNode = path.join(path.dirname(file), 'node.exe');
      return [executable(localNode) ? localNode : process.execPath, [entry, ...args], {}];
    }
  }
  if (/\.ps1$/i.test(file)) {
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-File', file, ...args], {}];
  }
  if ([file, ...args].some(part => /[\r\n\0]/.test(part))) {
    throw new Error('Windows batch commands cannot accept newline or NUL arguments');
  }
  // Escape cmd metacharacters and apply Windows native argument quoting.
  const escape = value => value.replace(/[()\[\]%!^"`<>&|;, *?]/g, '^$&');
  const line = [escape(file), ...args.map(value => escape(quoteWinArg(value)))].join(' ');
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', '"' + line + '"'], { windowsVerbatimArguments: true }];
}

export async function checkBinaryAvailability(candidates, versionArgs = ['--version'], options = {}) {
  let reason = 'Executable not found';
  for (const command of (Array.isArray(candidates) ? candidates : [candidates])) {
    try {
      const binary = resolveBinary(command, options);
      if (!binary) continue;
      const signal = AbortSignal.timeout(8000);
      const child = spawnAgentProcess(binary, versionArgs, { ...options, signal, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let spawnError;
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(0, 8192); });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(0, 8192); });
      child.once('error', error => { spawnError = error; });
      const code = await new Promise(resolve => child.once('close', resolve));
      if (code === 0 && !signal.aborted) {
        return { available: true, binary, version: (stdout.trim() || stderr.trim()) };
      }
      reason = signal.aborted ? 'Version command timed out after 8 seconds'
        : spawnError?.message ?? (stderr.trim() || `Version command exited with ${code}`);
    } catch (error) {
      reason = error.message;
    }
  }
  return { available: false, reason };
}

export function terminateProcessTree(child) {
  if (!child.pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 3000
    });
    if (result.status !== 0) child.kill('SIGKILL');
  } else if (grouped.has(child)) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  } else {
    child.kill('SIGKILL');
  }
}

export function spawnAgentProcess(command, args, { signal, ...options } = {}) {
  signal?.throwIfAborted();
  const [file, argv, platformOptions] = invocation(command, args, options);
  const child = spawn(file, argv, { ...options, ...platformOptions, shell: false, windowsHide: true, detached: !windows });
  if (!windows) grouped.add(child);
  const abort = () => terminateProcessTree(child);
  signal?.addEventListener('abort', abort, { once: true });
  child.once('close', () => signal?.removeEventListener('abort', abort));
  if (signal?.aborted) abort();
  return child;
}

export function createLineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  const push = chunk => {
    const lines = (remainder + (typeof chunk === 'string' ? chunk : decoder.write(chunk))).split('\n');
    remainder = lines.pop();
    for (const line of lines) onLine(line.replace(/\r$/, ''));
  };
  push.push = push;
  push.end = () => {
    push(decoder.end());
    const tail = remainder;
    remainder = '';
    if (tail) onLine(tail.replace(/\r$/, ''));
  };
  return push;
}

export function nativeCapabilities(multiAccount, quotaAware = false) {
  return {
    streaming: true, resume: true,
    sandboxModes: [...SANDBOX_MODES], multiAccount, quotaAware
  };
}

export function failureInfo(error) {
  if (typeof error === 'string') return { message: error };
  const status = Number(error?.httpStatus ?? error?.statusCode ?? error?.status);
  return {
    message: String(error?.message ?? 'Agent execution failed'),
    code: error?.code == null ? undefined : String(error.code),
    httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    resetsAt: error?.resetsAt ?? error?.resets_at,
    rawInfo: error?.rawInfo ?? error
  };
}

export function asOutput(value) {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}
