import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { resolveBinary } from '../adapters/common.mjs';

export async function openAccountShell({ agentId, alias, env }) {
  const windows = process.platform === 'win32';
  const command = windows
    ? resolveBinary('pwsh.exe') ?? 'powershell.exe'
    : process.env.SHELL || '/bin/sh';
  const args = windows ? ['-NoLogo', '-NoProfile'] : ['-i'];
  const childEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    // On Windows, Node can otherwise pick the inherited value of a differently cased key.
    if (windows) {
      for (const existing of Object.keys(childEnv)) {
        if (existing.toUpperCase() === key.toUpperCase()) delete childEnv[existing];
      }
    }
    childEnv[key] = value;
  }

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
