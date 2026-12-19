import path from 'node:path';
import { SANDBOX_MODES } from '../../contracts.mjs';
import { checkBinaryAvailability, classifyCommonFailure, resolveBinary } from '../common.mjs';
import { checkAcpConnection, executeAcp, listAcpModels } from './client.mjs';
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
  resume = true, fallbackCommand, versionArgs = ['--version'], spawnCommand, discoverModels = true
}) {
  if (typeof id !== 'string' || !id.trim() || typeof command !== 'string' || !command.trim()
      || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('ACP adapters require an id, executable command and string arguments');
  }
  function launchOptions(ctx) {
    const options = { cwd: ctx.cwd, env: { ...process.env, ...env, ...ctx.env } };
    const executable = resolveBinary(command, options) ? command : resolveFallback(fallbackCommand, options) ?? command;
    return { command: executable, args: [...args, ...(ctx.accountArgs ?? [])], env: options.env, spawnCommand };
  }

  return {
    id, displayName: displayName ?? id, kind: 'acp',
    connection: { type: 'acp', command, args, env, resume, fallbackCommand, versionArgs, sandboxModes },
    capabilities: {
      streaming: true, resume,
      sandboxModes: [...sandboxModes], multiAccount: false, quotaAware: false
    },
    async checkAvailability() {
      const options = { env: { ...process.env, ...env } };
      const availability = await checkBinaryAvailability(command, versionArgs, options);
      if (availability.available) return availability;
      const fallback = resolveFallback(fallbackCommand, options);
      return fallback ? checkBinaryAvailability(fallback, versionArgs, options) : availability;
    },
    async checkConnection() {
      const ctx = { cwd: process.cwd(), signal: AbortSignal.timeout(8000) };
      const launch = launchOptions(ctx);
      const binary = resolveBinary(launch.command, launch);
      if (!binary && !spawnCommand) return { available: false, reason: 'Executable not found' };
      const result = await checkAcpConnection(ctx, launch);
      return result.available ? { ...result, binary } : result;
    },
    classifyFailure: classifyCommonFailure,
    ...(discoverModels && {
      listModels({ timeoutMs }) {
        const ctx = { cwd: process.cwd(), signal: AbortSignal.timeout(timeoutMs) };
        return listAcpModels(ctx, launchOptions(ctx));
      }
    }),
    execute(ctx) {
      return executeAcp(ctx, { ...launchOptions(ctx), resume });
    }
  };
}

export const createCommandCodeAdapter = () => ({
  ...createAcpAdapter({
    id: 'command-code', displayName: 'Command Code', command: 'command-code', fallbackCommand: 'cmd',
    args: ['acp'], versionArgs: ['--version', '--no-auto-update'], discoverModels: false
  }),
  quotaProvider: createCommandCodeQuotaProvider()
});
export const createCopilotAdapter = () => createAcpAdapter({
  id: 'copilot', displayName: 'GitHub Copilot', command: 'copilot', args: ['--acp']
});
export const createOpenCodeAdapter = () => createAcpAdapter({
  id: 'opencode', displayName: 'OpenCode', command: 'opencode', args: ['acp']
});
