import { EVENT_TYPES } from '../../contracts.mjs';
import { asOutput, checkBinaryAvailability, classifyCommonFailure, failureInfo, nativeCapabilities } from '../common.mjs';
import { parseJsonLine, runCli } from '../cli-process.mjs';
import { createAgyQuotaProvider } from './quota.mjs';

export function parseAgyStreamEvent(obj, activeTools = new Set()) {
  const type = obj?.type ?? obj?.event;
  const step = obj?.step_update;
  const result = obj?.result;
  const sessionId = obj?.conversation_id ?? obj?.session_id ?? step?.conversation_id ?? result?.conversation_id ?? result?.session_id;
  const events = [];
  if (typeof sessionId === 'string') events.push({ type: EVENT_TYPES.SESSION_BOUND, sessionId });
  const parsed = { sessionId, events };
  if (!obj) return parsed;
  const content = obj.message?.content ?? obj.content;
  const blocks = Array.isArray(content) ? content : [obj];
  if (['result', 'final', 'completed'].includes(type) || obj.is_final === true) {
    const output = obj.structured_output ?? result?.structured_output ?? result?.response
      ?? result?.text ?? result ?? obj.output ?? obj.text ?? content;
    if (output !== undefined) parsed.output = asOutput(output);
    if (result?.usage) parsed.metadata = { tokenUsage: result.usage };
  } else if (type === 'step_update' && step) {
    if (step.step_type === 'tool') {
      const tool = step.tool_name ?? step.tool_info?.name ?? 'tool';
      const key = `${sessionId ?? ''}:${step.step_index}`;
      if (!activeTools.has(key)) {
        events.push({ type: EVENT_TYPES.TOOL_START, tool }, { type: EVENT_TYPES.ACTIVITY, phase: 'running', label: tool });
      }
      if (step.state === 'DONE') {
        events.push({ type: EVENT_TYPES.TOOL_END, tool, ok: !step.tool_info?.error });
        activeTools.delete(key);
      } else {
        activeTools.add(key);
      }
    } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
      parsed.text = step.text_delta;
      events.push({ type: EVENT_TYPES.PROGRESS_REPORT, text: step.text_delta });
    } else if (['thinking', 'thought', 'reasoning'].includes(step.step_type)) {
      events.push({ type: EVENT_TYPES.ACTIVITY, phase: 'planning', label: 'Thinking' });
    }
  } else if (['thinking', 'thought', 'reasoning'].includes(type)) {
    events.push({ type: EVENT_TYPES.ACTIVITY, phase: 'planning', label: 'Thinking' });
  } else if (['tool_end', 'tool_result', 'tool_call_update'].includes(type)) {
    events.push({
      type: EVENT_TYPES.TOOL_END, tool: obj.name ?? obj.tool_name ?? obj.tool ?? 'tool',
      ok: !(obj.error || obj.is_error || obj.status === 'failed')
    });
  } else if (['tool', 'tool_use', 'tool_call', 'tool_start', 'assistant', 'message', 'text'].includes(type)
    && (obj.role ?? obj.message?.role ?? 'assistant') === 'assistant') {
    const texts = [];
    for (const block of blocks) {
      if (['tool', 'tool_use', 'tool_call', 'tool_start'].includes(block.type ?? type)) {
        const tool = block.name ?? block.tool_name ?? block.tool ?? 'tool';
        events.push({ type: EVENT_TYPES.TOOL_START, tool }, { type: EVENT_TYPES.ACTIVITY, phase: 'running', label: tool });
      } else if (['thinking', 'thought', 'reasoning'].includes(block.type)) {
        events.push({ type: EVENT_TYPES.ACTIVITY, phase: 'planning', label: 'Thinking' });
      } else {
        const text = block.text ?? block.delta?.text ?? (typeof content === 'string' ? content : obj.message?.text);
        if (typeof text === 'string' && text) {
          texts.push(text);
          events.push({ type: EVENT_TYPES.PROGRESS_REPORT, text });
        }
      }
    }
    parsed.text = texts.join('\n');
  }
  const error = result?.error || obj.error;
  const status = String(result?.status ?? obj.status ?? '').toLowerCase();
  if (type === 'error' || error || obj.is_error || ['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
    parsed.failure = failureInfo({
      message: error?.message ?? asOutput(error ?? obj.message ?? obj.text ?? 'Antigravity CLI failed'),
      code: error?.code ?? error?.type ?? obj.code,
      httpStatus: error?.status ?? obj.httpStatus,
      rawInfo: obj
    });
  }
  return parsed;
}

export function createAgyAdapter({ command = 'agy', args: prefix = [], spawnCommand } = {}) {
  return {
    id: 'agy',
    displayName: 'Antigravity CLI',
    kind: 'native',
    capabilities: nativeCapabilities(false),
    quotaProvider: createAgyQuotaProvider(command, prefix, spawnCommand),
    checkAvailability: () => checkBinaryAvailability(command),
    classifyFailure: classifyCommonFailure,
    execute(ctx) {
      const args = [...prefix, '-p', ctx.prompt, '--output-format', 'stream-json'];
      if (ctx.sessionId) args.push('--resume', ctx.sessionId);
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort) args.push('--effort', ctx.effort);
      if (ctx.schemaPath) args.push('--json-schema', ctx.schemaPath);
      if (ctx.sandbox === 'danger') args.push('--dangerously-skip-permissions');
      else args.push('--mode', ctx.sandbox === 'workspace-write' ? 'accept-edits' : 'plan');
      const activeTools = new Set();
      return runCli(ctx, {
        command, args, spawnCommand, onLine: line => parseAgyStreamEvent(parseJsonLine(line), activeTools),
        env: { ...process.env, ...ctx.env }
      });
    }
  };
}
