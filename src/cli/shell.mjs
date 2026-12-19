import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../adapters/common.mjs';

export function buildShellEnv(env, baseEnv = process.env, { unset = [] } = {}) {
  const windows = process.platform === 'win32';
  const childEnv = { ...baseEnv };
  const removeKey = target => {
    if (!windows) {
      delete childEnv[target];
      return;
    }
    const upper = target.toUpperCase();
    for (const existing of Object.keys(childEnv)) {
      if (existing.toUpperCase() === upper) delete childEnv[existing];
    }
  };
  for (const key of unset) removeKey(key);
  for (const [key, value] of Object.entries(env ?? {})) {
    // On Windows, Node can otherwise pick the inherited value of a differently cased key.
    removeKey(key);
    if (value !== undefined && value !== null) childEnv[key] = String(value);
  }
  return childEnv;
}

export async function openAccountShell({ agentId, alias, env, unset = [] }) {
  const windows = process.platform === 'win32';
  const command = windows
    ? resolveBinary('pwsh.exe') ?? 'powershell.exe'
    : process.env.SHELL || '/bin/sh';
  const args = windows ? ['-NoLogo', '-NoProfile'] : ['-i'];
  const childEnv = buildShellEnv(env, process.env, { unset });

  process.stderr.write(`Account shell for ${agentId}/${alias}. Type exit to return.\n`);
  // The foreground shell receives console interrupts and decides how to handle them.
  const keepParentAlive = () => {};
  process.on('SIGINT', keepParentAlive);
  try {
    const child = spawn(command, args, { env: childEnv, stdio: 'inherit' });
    const [code, signal] = await once(child, 'exit');
    process.exitCode = code ?? (constants.signals[signal] ? 128 + constants.signals[signal] : 1);
  } finally {
    process.off('SIGINT', keepParentAlive);
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function windowsAgyShellScript(env, unset) {
  const quote = value => `'${String(value).replaceAll("'", "''")}'`;
  const home = env.USERPROFILE;
  const root = path.win32.parse(home).root;
  const drive = root.replace(/\\$/, '');
  const values = { ...env, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) };
  return [
    ...unset.map(key => `Remove-Item -LiteralPath ${quote('Env:' + key)} -ErrorAction SilentlyContinue`),
    ...Object.entries(values).map(([key, value]) => `Set-Item -LiteralPath ${quote('Env:' + key)} -Value ${quote(value)}`),
    'Set-Variable -Name HOME -Scope Global -Force -Value $env:USERPROFILE',
    '(Get-PSProvider FileSystem).Home = $env:USERPROFILE',
    'Set-Location -LiteralPath $env:USERPROFILE -ErrorAction Stop'
  ].join('\n');
}

function launchDetached(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function openAccountTerminal({ agentId, alias, env, unset = [], cwd = process.cwd() }) {
  const childEnv = buildShellEnv(env, process.env, { unset });
  if (process.platform === 'win32') {
    const shell = resolveBinary('pwsh.exe') ?? 'powershell.exe';
    const title = `aic: ${agentId}/${alias}`.replace(/[^a-zA-Z0-9 _.:/-]/g, ' ');
    const args = ['-NoLogo', '-NoProfile'];
    const agyHome = agentId === 'agy' && env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === 'true' ? env.USERPROFILE : null;
    if (agyHome) {
      const script = windowsAgyShellScript(env, unset);
      args.push('-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'));
    }
    await launchDetached('cmd.exe', ['/d', '/c', 'start', title, shell, ...args], {
      env: childEnv, cwd: agyHome || cwd, windowsHide: false
    });
    return;
  }
  if (process.platform === 'darwin') {
    const exports = Object.entries(env ?? {})
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `export ${key}=${shellQuote(value)}`);
    const unsets = unset.map(key => `unset ${key}`);
    const script = [...unsets, ...exports, `cd ${shellQuote(cwd)}`].join('; ');
    await launchDetached('osascript', [
      '-e', 'on run argv',
      '-e', 'tell application "Terminal"',
      '-e', 'activate',
      '-e', 'do script (item 1 of argv)',
      '-e', 'end tell',
      '-e', 'end run',
      script
    ], { env: childEnv, cwd });
    return;
  }
  const terminals = [
    ['x-terminal-emulator', []],
    ['gnome-terminal', []],
    ['konsole', []],
    ['xfce4-terminal', []],
    ['xterm', []]
  ];
  for (const [bin, args] of terminals) {
    if (resolveBinary(bin)) {
      await launchDetached(bin, args, { env: childEnv, cwd });
      return;
    }
  }
  throw new Error('No supported terminal emulator found. Use `aic shell <agent> <alias>` from a terminal instead.');
}
