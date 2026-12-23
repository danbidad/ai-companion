import os from 'node:os';
import path from 'node:path';
import { EVENT_TYPES, summarizeToolEvent } from '../../contracts.mjs';
import { readJsonSafe } from '../../utils/fs.mjs';
import { asOutput, checkBinaryAvailability, classifyCommonFailure, failureInfo, nativeCapabilities } from '../common.mjs';
import { parseJsonLine, runCli } from '../cli-process.mjs';

export function parseClaudeStreamEvent(obj) {
  const sessionId = obj?.session_id;
  const events = [];
  if (typeof sessionId === 'string') events.push({ type: EVENT_TYPES.SESSION_BOUND, sessionId });
  const parsed = { sessionId, events };
  if (obj?.type === 'assistant') {
    const texts = [];
    parsed.failure = obj.error ? failureInfo({
      message: obj.message?.content?.find?.(block => block.type === 'text')?.text ?? asOutput(obj.error),
      code: typeof obj.error === 'string' ? obj.error : obj.error.code, rawInfo: obj
    }) : null;
    for (const block of obj.message?.content ?? []) {
      if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        const tool = block.name ?? 'tool';
        const toolEvent = { type: EVENT_TYPES.TOOL_START, tool, toolCallId: block.id, input: block.input };
        events.push(toolEvent, { type: EVENT_TYPES.ACTIVITY, phase: 'running',
          label: summarizeToolEvent(toolEvent, { includeDetail: false }) });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        texts.push(block.text);
        events.push({ type: EVENT_TYPES.PROGRESS_REPORT, text: block.text });
      } else if (block.type === 'thinking') {
        events.push({ type: EVENT_TYPES.ACTIVITY, phase: 'planning', label: 'Thinking' });
      }
    }
    parsed.text = texts.join('\n');
  } else if (obj?.type === 'result') {
    const output = obj.structured_output ?? obj.result;
    if (output !== undefined) parsed.output = asOutput(output);
    if (obj.usage) parsed.metadata = { tokenUsage: obj.usage };
    if (obj.is_error || obj.error || obj.subtype?.startsWith('error')) {
      parsed.failure = failureInfo({
        message: obj.error?.message ?? obj.errors?.join?.('\n') ?? asOutput(obj.error ?? output ?? obj.subtype ?? 'Claude failed'),
        code: obj.error?.code ?? obj.subtype,
        httpStatus: obj.error?.status ?? obj.status,
        rawInfo: obj
      });
    }
  }
  return parsed;
}

export function createClaudeAdapter({ command = 'claude', args: prefix = [], spawnCommand } = {}) {
  const resolveAccountEnv = ({ home }) => ({ CLAUDE_CONFIG_DIR: home });
  return {
    id: 'claude',
    displayName: 'Claude Code',
    kind: 'native',
    capabilities: nativeCapabilities(true),
    checkAvailability: () => checkBinaryAvailability(command),
    classifyFailure: classifyCommonFailure,
    resolveAccountEnv,
    readAccountIdentity({ home }) {
      const userHome = os.homedir();
      const defaultHome = path.join(userHome, '.claude');
      const profileHome = home ? path.resolve(home) : defaultHome;
      const paths = [path.join(profileHome, '.claude.json')];
      if (path.relative(profileHome, defaultHome) === '') paths.push(path.join(userHome, '.claude.json'));
      for (const file of paths) {
        const email = readJsonSafe(file)?.oauthAccount?.emailAddress;
        if (typeof email === 'string' && email.trim()) return email.trim();
      }
      return null;
    },
    execute(ctx) {
      const args = [...prefix, '-p', ctx.prompt, '--output-format', 'stream-json', '--verbose'];
      if (ctx.sessionId) args.push('--resume', ctx.sessionId);
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort) args.push('--effort', ctx.effort);
      if (ctx.sandbox === 'danger') args.push('--dangerously-skip-permissions');
      else args.push('--permission-mode', ctx.sandbox === 'workspace-write' ? 'acceptEdits' : 'plan');
      if (ctx.sessionDir && ctx.sandbox !== 'danger') args.push('--add-dir', ctx.sessionDir);
      return runCli(ctx, {
        command, args, spawnCommand, onLine: line => parseClaudeStreamEvent(parseJsonLine(line)),
        env: { ...process.env, ...(ctx.accountHome && resolveAccountEnv({ home: ctx.accountHome })), ...ctx.env }
      });
    }
  };
}
