import { checkBinaryAvailability, classifyCommonFailure, nativeCapabilities } from '../common.mjs';
import { executeCodex } from './app-server-client.mjs';
import { createCodexQuotaProvider } from './quota.mjs';

export function createCodexAdapter(options = {}) {
  return {
    id: 'codex',
    displayName: 'OpenAI Codex',
    kind: 'native',
    capabilities: nativeCapabilities(true, true),
    checkAvailability: () => checkBinaryAvailability(options.command ?? 'codex'),
    execute: ctx => executeCodex(ctx, options),
    classifyFailure: classifyCommonFailure,
    resolveAccountEnv: ({ home }) => ({ CODEX_HOME: home }),
    quotaProvider: createCodexQuotaProvider(options)
  };
}
