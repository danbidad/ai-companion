import path from 'node:path';
import { SANDBOX_MODES } from '../../contracts.mjs';
import { checkBinaryAvailability, classifyCommonFailure, resolveBinary } from '../common.mjs';
import { executeAcp } from './client.mjs';
import { createCommandCodeQuotaProvider } from './command-code-quota.mjs';

function resolveFallback(command, options) {
  if (!command) return null;
  if (process.platform === 'win32' && command === 'cmd') {
    const systemRoot = path.resolve(process.env.SystemRoot || 'C:\\Windows').toLowerCase() + path.sep;
    // "cmd" is also a Command Code alias on Windows.
    return resolveBinary(command, { ...options, accept: file => !file.toLowerCase().startsWith(systemRoot) });
  }
  return resolveBinary(command, options);
}

export function createAcpAdapter({
  id, displayName, command, args = [], env, sandboxModes = SANDBOX_MODES,
  resume = true, fallbackCommand, versionArgs = ['--version'], spawnCommand
}) {
  if (typeof id !== 'string' || !id.trim() || typeof command !== 'string' || !command.trim()
      || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('ACP adapters require an id, executable command and string arguments');
  }
  return {
    id, displayName: displayName ?? id, kind: 'acp',
    capabilities: {
      streaming: true, resume, structuredOutput: 'prompt-enforced',
      sandboxModes: [...sandboxModes], multiAccount: false, quotaAware: false
    },
    async checkAvailability() {
      const availability = await checkBinaryAvailability(command, versionArgs);
      if (availability.available) return availability;
      const fallback = resolveFallback(fallbackCommand);
      return fallback ? checkBinaryAvailability(fallback, versionArgs) : availability;
    },
    classifyFailure: classifyCommonFailure,
    execute(ctx) {
      const options = { cwd: ctx.cwd, env: { ...process.env, ...env, ...ctx.env } };
      const executable = resolveBinary(command, options) ? command : resolveFallback(fallbackCommand, options) ?? command;
      return executeAcp(ctx, { command: executable, args, env, spawnCommand, resume });
    }
  };
}

export const createCommandCodeAdapter = () => ({
  ...createAcpAdapter({
    id: 'command-code', displayName: 'Command Code', command: 'command-code', fallbackCommand: 'cmd',
    args: ['acp'], versionArgs: ['--version', '--no-auto-update']
  }),
  quotaProvider: createCommandCodeQuotaProvider()
});
export const createCopilotAdapter = () => createAcpAdapter({
  id: 'copilot', displayName: 'GitHub Copilot', command: 'copilot', args: ['--acp']
});
export const createOpenCodeAdapter = () => createAcpAdapter({
  id: 'opencode', displayName: 'OpenCode', command: 'opencode', args: ['acp']
});
