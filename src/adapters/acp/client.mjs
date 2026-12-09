import { EVENT_TYPES, parseProgressMarker } from '../../contracts.mjs';
import { runStdioRpc } from '../stdio-rpc.mjs';

const writableKinds = new Set(['read', 'search', 'edit', 'move', 'think']);
const terminalToolStatus = new Set(['completed', 'failed', 'cancelled']);

function permissionOutcome(sandbox, params) {
  const kind = params.toolCall?.kind;
  const allow = sandbox === 'danger' || (sandbox === 'workspace-write' && (!kind || writableKinds.has(kind)));
  const decision = allow ? 'allow' : 'reject';
  const options = Array.isArray(params.options) ? params.options : [];
  const selected = options.find(option => option.kind === decision + '_once')
    ?? options.find(option => option.kind === decision + '_always');
  return { outcome: selected
    ? { outcome: 'selected', optionId: selected.optionId }
    : { outcome: 'cancelled' } };
}

export function executeAcp(ctx, { command, args = [], env, spawnCommand, resume = true }) {
  let sessionId = ctx.sessionId ?? null;
  let rawOutput = '';
  let progressLine = '';
  let prompting = false;
  let promptRequest;
  let lastActivityKey = null;
  const tools = new Map();
  const emit = event => ctx.emit?.(event);

  function emitActivity(phase, label) {
    const key = `${phase}:${label}`;
    if (key === lastActivityKey) return;
    lastActivityKey = key;
    emit({ type: EVENT_TYPES.ACTIVITY, phase, label });
  }

  function progress(text) {
    if (parseProgressMarker(text)) {
      lastActivityKey = null;
      emit({ type: EVENT_TYPES.PROGRESS_REPORT, text });
    }
  }

  function update(method, params) {
    if (!prompting || method !== 'session/update' || (params.sessionId && params.sessionId !== sessionId)) return;
    const update = params.update;
    if (!update) return;
    const type = update.sessionUpdate;
    if (type === 'agent_message_chunk' && typeof update.content?.text === 'string') {
      const text = update.content.text;
      rawOutput += text;
      const lines = (progressLine + text).split(/\r?\n/);
      progressLine = lines.pop();
      for (const line of lines) progress(line);
      emitActivity('running', 'Agent message');
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      const id = update.toolCallId;
      const previous = tools.get(id);
      const tool = update.name ?? previous?.tool ?? update.title ?? update.kind ?? 'tool';
      const summary = update.title ?? previous?.summary ?? tool;
      const done = terminalToolStatus.has(update.status);
      if (!previous) {
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.TOOL_START, tool, phase: 'running', summary });
      } else if (!done && summary !== previous.summary) {
        emitActivity('running', summary);
      }
      if (done && !previous?.done) {
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.TOOL_END, tool, summary, ok: update.status === 'completed' });
      }
      tools.set(id, { tool, summary, done: done || previous?.done });
    } else if (type === 'plan' || type === 'plan_update') {
      const text = update.entries?.map(entry => entry.content).filter(Boolean).join('\n');
      if (text) {
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.PROGRESS_REPORT, text });
      }
    } else if (type === 'agent_thought_chunk') {
      emitActivity('planning', 'Thinking');
    }
  }

  return runStdioRpc(ctx, {
    command, args, env: { ...process.env, ...env, ...ctx.env }, spawnCommand,
    getOutput: () => rawOutput, getSessionId: () => sessionId, onNotification: update,
    onRequest(method, params) {
      if (method === 'session/request_permission') {
        if (ctx.signal?.aborted || (sessionId && params.sessionId && params.sessionId !== sessionId)) {
          return { outcome: { outcome: 'cancelled' } };
        }
        return permissionOutcome(ctx.sandbox, params);
      }
    },
    async onCancel(rpc) {
      if (!sessionId) return;
      await rpc.notifyAndFlush('session/cancel', { sessionId });
      if (promptRequest) await rpc.waitBriefly(promptRequest, 150);
    },
    async run(rpc) {
      const info = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: {}, terminal: false } });
      if (info?.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${info?.protocolVersion}`);
      ctx.signal?.throwIfAborted();
      const params = { cwd: ctx.cwd, mcpServers: [] };
      if (sessionId) {
        if (!resume || info.agentCapabilities?.loadSession === false) throw new Error('ACP agent does not support session loading');
        await rpc.request('session/load', { ...params, sessionId });
      } else {
        const session = await rpc.request('session/new', params);
        sessionId = session?.sessionId ?? null;
      }
      ctx.signal?.throwIfAborted();
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('ACP agent did not return a session ID');
      emit({ type: EVENT_TYPES.SESSION_BOUND, sessionId, transport: 'stdio' });
      ctx.signal?.throwIfAborted();
      prompting = true;
      promptRequest = rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: ctx.prompt }] });
      const result = await promptRequest;
      progress(progressLine);
      if (result?.stopReason === 'cancelled' || result?.stopReason === 'refusal') {
        return { rawOutput, sessionId, exitCode: 1, failure: { message: `ACP prompt stopped: ${result.stopReason}`, rawInfo: result } };
      }
      return { rawOutput, sessionId, exitCode: 0, failure: null };
    }
  });
}
