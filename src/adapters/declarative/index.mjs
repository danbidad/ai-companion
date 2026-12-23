import { EVENT_TYPES, SANDBOX_MODES, parseProgressMarker } from '../../contracts.mjs';
import { createAcpAdapter } from '../acp/index.mjs';
import { asOutput, checkBinaryAvailability, classifyCommonFailure, failureInfo } from '../common.mjs';
import { parseJsonLine, runCli } from '../cli-process.mjs';

const variables = ['prompt', 'cwd', 'model', 'effort', 'sessionId', 'sessionDir', 'sandbox'];
const template = /\{\{\s*(\w+)\s*\}\}/g;

function getField(value, field) {
  if (!field) return undefined;
  if (value != null && Object.hasOwn(value, field)) return value[field];
  for (const key of field.split('.')) {
    if (value == null || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

export function createDeclarativeAdapter(def) {
  const adapter = createAdapter(def);
  const { accountHomeEnv, accountArgs = [] } = def;
  const { spawnCommand, ...connection } = def;
  adapter.connection = connection;
  if (accountHomeEnv || accountArgs.some(arg => arg.includes('{{home}}'))) {
    adapter.capabilities.multiAccount = true;
    if (accountHomeEnv) adapter.resolveAccountEnv = ({ home }) => ({ [accountHomeEnv]: home });
    const execute = adapter.execute;
    adapter.execute = ctx => execute({ ...ctx, accountArgs: ctx.accountHome
      ? accountArgs.map(arg => arg.replaceAll('{{home}}', () => ctx.accountHome)) : [] });
  }
  return adapter;
}

function createAdapter(def) {
  if (def?.type === 'acp') return createAcpAdapter(def);
  if (def?.type !== 'cli') throw new TypeError('Expected a CLI or ACP adapter definition');
  const {
    id, displayName = id, command, args = [], resumeArgs = [], promptViaStdin = false,
    outputFormat = 'text', sessionIdField = 'session_id', outputField, env = {},
    sandboxModes = SANDBOX_MODES, spawnCommand, versionArgs
  } = def;
  if (typeof id !== 'string' || !id.trim() || typeof command !== 'string' || !command.trim()
    || ![args, resumeArgs].every(parts => Array.isArray(parts) && parts.every(part => typeof part === 'string'))
    || !['text', 'json', 'ndjson'].includes(outputFormat)) {
    throw new TypeError('Invalid CLI adapter id, command, arguments or output format');
  }
  return {
    id, displayName, kind: 'cli',
    capabilities: {
      streaming: true,
      resume: resumeArgs.length > 0 || args.some(arg => /\{\{\s*sessionId\s*\}\}/.test(arg)),
      sandboxModes: [...sandboxModes], multiAccount: false, quotaAware: false
    },
    checkAvailability: () => checkBinaryAvailability(command, versionArgs, { env: { ...process.env, ...env } }),
    classifyFailure: classifyCommonFailure,
    async execute(ctx) {
      const substitute = part => part.replace(template, (match, key) => variables.includes(key) ? ctx[key] ?? '' : match);
      const argv = [...(ctx.accountArgs ?? []), ...args.map(substitute),
        ...(ctx.sessionId ? resumeArgs.map(substitute) : [])];
      const executionEnv = {
        ...process.env, ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, substitute(String(value))])),
        ...ctx.env
      };
      const result = await runCli(ctx, {
        command, args: argv, env: executionEnv, input: promptViaStdin ? ctx.prompt : undefined, spawnCommand,
        onLine: outputFormat === 'ndjson' ? line => {
          const data = parseJsonLine(line);
          if (data === null) return null;
          const text = getField(data, outputField) ?? (outputField ? undefined : data);
          const output = text === undefined ? undefined : asOutput(text);
          return {
            sessionId: getField(data, sessionIdField), output,
            events: parseProgressMarker(output) ? [{ type: EVENT_TYPES.PROGRESS_REPORT, text: output }] : []
          };
        } : undefined
      });
      if (outputFormat !== 'json' || result.exitCode !== 0) return result;
      try {
        const data = JSON.parse(result.rawOutput);
        const sessionId = getField(data, sessionIdField);
        if (typeof sessionId === 'string' && sessionId) {
          ctx.emit?.({ type: EVENT_TYPES.SESSION_BOUND, sessionId, transport: 'cli' });
          result.sessionId = sessionId;
        }
        if (outputField) result.rawOutput = asOutput(getField(data, outputField));
      } catch (error) {
        result.exitCode = 1;
        result.failure = failureInfo(error);
      }
      return result;
    }
  };
}
