import { EVENT_TYPES } from '../../contracts.mjs';
import { asOutput, checkBinaryAvailability, classifyCommonFailure, failureInfo, nativeCapabilities } from '../common.mjs';
import { parseJsonLine, runCli } from '../cli-process.mjs';
import { buildAgyExecutionEnv, createAgyQuotaProvider, resolveAgyAccountEnv, resolveAgyAccountUnset } from './quota.mjs';

const parserStates = new WeakMap();
const nonToolStepTypes = new Set([
  'agent_response', 'user_input', 'system_message', 'checkpoint', 'finish',
  'thinking', 'thought', 'reasoning'
]);

function getParserState(stateOrTools) {
  if (stateOrTools && typeof stateOrTools === 'object' && !(stateOrTools instanceof Set)
    && stateOrTools.activeTools instanceof Set && stateOrTools.responseBuffers instanceof Map) {
    return stateOrTools;
  }
  const activeTools = stateOrTools instanceof Set ? stateOrTools : new Set();
  let state = parserStates.get(activeTools);
  if (!state) {
    state = { activeTools, responseBuffers: new Map(), lastActivityKey: null };
    parserStates.set(activeTools, state);
  }
  return state;
}

export function createAgyStreamState() {
  return { activeTools: new Set(), responseBuffers: new Map(), lastActivityKey: null };
}

function looksLikeStructuredJson(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false;
  try {
    const value = JSON.parse(trimmed);
    return value !== null && typeof value === 'object';
  } catch {
    return false;
  }
}

function emitResponseLines(state, key, events, buffered) {
  for (const line of buffered.split(/\r?\n/)) {
    if (!line.trim()) continue;
    state.lastActivityKey = null;
    events.push({ type: EVENT_TYPES.PROGRESS_REPORT, text: line });
  }
}

function flushResponseBuffer(state, key, events) {
  const buffered = state.responseBuffers.get(key);
  state.responseBuffers.delete(key);
  if (typeof buffered !== 'string') return;
  const cleaned = buffered.trim();
  if (!cleaned || looksLikeStructuredJson(cleaned)) return;
  emitResponseLines(state, key, events, buffered);
}

// Streamed agent_response deltas are fragments: emit each completed line as
// it arrives (instead of a generic activity label) and keep the remainder
// buffered. JSON-looking output is held back so the flush-time structured
// JSON check still applies to the whole response.
function emitBufferedResponseLines(state, key, events) {
  const buffered = state.responseBuffers.get(key);
  if (typeof buffered !== 'string' || !buffered) return;
  const head = buffered.replace(/^\s+/, '');
  if (head.startsWith('{') || /^\[\s*[{["\d-]/.test(head)) return;
  const lines = buffered.split(/\r?\n/);
  const rest = lines.pop() ?? '';
  state.responseBuffers.set(key, rest);
  emitResponseLines(state, key, events, lines.join('\n'));
}

function flushOtherResponseBuffers(state, keepKey, events) {
  for (const key of [...state.responseBuffers.keys()]) {
    if (key !== keepKey) flushResponseBuffer(state, key, events);
  }
}

function emitActivityOnce(state, phase, label, events) {
  const key = `${phase}:${label}`;
  if (state.lastActivityKey === key) return;
  state.lastActivityKey = key;
  events.push({ type: EVENT_TYPES.ACTIVITY, phase, label });
}

export function parseAgyStreamEvent(obj, stateOrTools = new Set()) {
  const state = getParserState(stateOrTools);
  const { activeTools } = state;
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
    flushOtherResponseBuffers(state, null, events);
    const output = obj.structured_output ?? result?.structured_output ?? result?.response
      ?? result?.text ?? result ?? obj.output ?? obj.text ?? content;
    if (output !== undefined) parsed.output = asOutput(output);
    if (result?.usage) parsed.metadata = { tokenUsage: result.usage };
  } else if (type === 'step_update' && step) {
    const key = `${sessionId ?? ''}:${step.step_index ?? ''}`;
    if (step.step_type !== 'agent_response') flushOtherResponseBuffers(state, null, events);
    if (step.step_type === 'tool' || step.step_type === 'subagent'
      || (!nonToolStepTypes.has(step.step_type) && (step.tool_name || step.tool_info || step.subagent_info))) {
      const tool = step.tool_name ?? step.tool_info?.name ?? step.step_type ?? 'tool';
      const toolCallId = step.step_index == null ? undefined : key;
      const input = step.tool_info?.input ?? step.tool_info?.parameters ?? step.subagent_info;
      if (!activeTools.has(key)) {
        state.lastActivityKey = null;
        events.push({ type: EVENT_TYPES.TOOL_START, tool, toolCallId, input });
      }
      if (step.state === 'DONE') {
        state.lastActivityKey = null;
        events.push({
          type: EVENT_TYPES.TOOL_END, tool, toolCallId, input,
          ok: !(step.tool_info?.error || step.subagent_info?.error || step.error)
        });
        activeTools.delete(key);
      } else {
        activeTools.add(key);
      }
    } else if (step.step_type === 'checkpoint') {
      emitActivityOnce(state, 'running', 'Checkpoint', events);
    } else if (step.step_type === 'agent_response') {
      flushOtherResponseBuffers(state, key, events);
      const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
      if (delta) parsed.text = delta;
      if (step.state === 'ACTIVE') {
        if (delta) state.responseBuffers.set(key, (state.responseBuffers.get(key) ?? '') + delta);
        emitBufferedResponseLines(state, key, events);
      } else if (step.state === 'DONE') {
        if (delta && !looksLikeStructuredJson(delta)) {
          state.responseBuffers.set(key, (state.responseBuffers.get(key) ?? '') + delta);
        }
        flushResponseBuffer(state, key, events);
      } else if (delta) {
        if (!looksLikeStructuredJson(delta)) {
          state.responseBuffers.set(key, (state.responseBuffers.get(key) ?? '') + delta);
        }
        flushResponseBuffer(state, key, events);
      }
    } else if (['thinking', 'thought', 'reasoning'].includes(step.step_type)) {
      emitActivityOnce(state, 'planning', 'Thinking', events);
    }
  } else if (['thinking', 'thought', 'reasoning'].includes(type)) {
    flushOtherResponseBuffers(state, null, events);
    emitActivityOnce(state, 'planning', 'Thinking', events);
  } else if (['tool_end', 'tool_result', 'tool_call_update'].includes(type)) {
    flushOtherResponseBuffers(state, null, events);
    state.lastActivityKey = null;
    events.push({
      type: EVENT_TYPES.TOOL_END, tool: obj.name ?? obj.tool_name ?? obj.tool ?? 'tool',
      toolCallId: obj.tool_call_id ?? obj.tool_use_id,
      ok: !(obj.error || obj.is_error || obj.status === 'failed')
    });
  } else if (['tool', 'tool_use', 'tool_call', 'tool_start', 'assistant', 'message', 'text'].includes(type)
    && (obj.role ?? obj.message?.role ?? 'assistant') === 'assistant') {
    flushOtherResponseBuffers(state, null, events);
    const texts = [];
    for (const block of blocks) {
      if (['tool', 'tool_use', 'tool_call', 'tool_start'].includes(block.type ?? type)) {
        const tool = block.name ?? block.tool_name ?? block.tool ?? 'tool';
        const toolCallId = block.tool_call_id ?? block.tool_use_id ?? block.id;
        state.lastActivityKey = null;
        events.push({ type: EVENT_TYPES.TOOL_START, tool, toolCallId, input: block.input });
      } else if (['thinking', 'thought', 'reasoning'].includes(block.type)) {
        emitActivityOnce(state, 'planning', 'Thinking', events);
      } else {
        const text = block.text ?? block.delta?.text ?? (typeof content === 'string' ? content : obj.message?.text);
        if (typeof text === 'string' && text) {
          texts.push(text);
          if (!looksLikeStructuredJson(text)) {
            state.lastActivityKey = null;
            events.push({ type: EVENT_TYPES.PROGRESS_REPORT, text });
          }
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
    capabilities: nativeCapabilities(true, true),
    quotaProvider: createAgyQuotaProvider(command, prefix, spawnCommand),
    checkAvailability: () => checkBinaryAvailability(command),
    classifyFailure: classifyCommonFailure,
    resolveAccountEnv: resolveAgyAccountEnv,
    resolveAccountUnset: resolveAgyAccountUnset,
    execute(ctx) {
      const account = { ...ctx.accountProfile, home: ctx.accountHome ?? ctx.accountProfile?.home };
      const args = [...prefix, '--output-format', 'stream-json'];
      if (ctx.sessionId) args.push('--resume', ctx.sessionId);
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort) args.push('--effort', ctx.effort);
      if (ctx.sandbox === 'danger') args.push('--dangerously-skip-permissions');
      else args.push('--mode', ctx.sandbox === 'workspace-write' ? 'accept-edits' : 'plan');
      if (ctx.sessionDir && ctx.sandbox !== 'danger') args.push('--add-dir', ctx.sessionDir);
      const state = createAgyStreamState();
      return runCli(ctx, {
        command, args, input: ctx.prompt, spawnCommand,
        onLine: line => parseAgyStreamEvent(parseJsonLine(line), state),
        env: buildAgyExecutionEnv(process.env, ctx.env, { account, authMode: ctx.accountAuthMode })
      });
    }
  };
}
