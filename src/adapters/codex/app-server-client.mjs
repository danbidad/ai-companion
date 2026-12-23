import { APP_NAME, APP_VERSION, EVENT_TYPES, parseProgressMarker } from '../../contracts.mjs';
import { failureInfo } from '../common.mjs';
import { runStdioRpc } from '../stdio-rpc.mjs';

const toolTypes = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabToolCall', 'collabAgentToolCall', 'subAgentActivity',
  'webSearch', 'imageView', 'imageGeneration'
]);
const subagentToolTypes = new Set(['collabToolCall', 'collabAgentToolCall', 'subAgentActivity']);
const ignoredActivityTypes = new Set(['userMessage', 'agentMessage']);

function subagentInput(item) {
  const input = {};
  for (const key of ['kind', 'tool', 'title', 'description', 'name', 'model', 'reasoningEffort', 'agentPath', 'agentThreadId', 'receiverThreadIds', 'prompt']) {
    if (item[key] != null) input[key] = item[key];
  }
  return Object.keys(input).length ? input : undefined;
}

export function executeCodex(ctx, { command = 'codex', spawnCommand } = {}) {
  let sessionId = ctx.sessionId ?? null;
  let bound = false;
  let turnId;
  let turnRequested = false;
  let final;
  let partial = '';
  let unphased = '';
  let turnError;
  const finished = Promise.withResolvers();
  const activeTurn = Promise.withResolvers();
  const emit = event => ctx.emit?.(event);

  function bind(id) {
    if (typeof id !== 'string' || !id || (bound && id === sessionId)) return;
    sessionId = id;
    bound = true;
    emit({ type: EVENT_TYPES.SESSION_BOUND, sessionId, transport: 'stdio' });
  }

  function captureTurnId(id) {
    if (id) {
      turnId = id;
      activeTurn.resolve(id);
    }
  }

  function onNotification(method, params) {
    if (method === 'thread/started' && !bound) {
      const id = params.thread?.id ?? params.threadId;
      if (!sessionId || sessionId === id) bind(id);
    }
    if (params.threadId && params.threadId !== sessionId) return;
    if (!turnRequested || (turnId && params.turnId && params.turnId !== turnId)) return;
    if (method === 'turn/started') captureTurnId(params.turn?.id);
    if (method === 'error' && !params.willRetry) turnError = params.error;
    if (method === 'turn/completed' && (!turnId || !params.turn?.id || params.turn.id === turnId)) {
      for (const item of params.turn?.items ?? []) {
        if (item.type === 'agentMessage' && item.phase === 'final_answer') final ??= item.text;
        if (item.type === 'agentMessage' && !item.phase && !parseProgressMarker(item.text)) {
          unphased ||= item.text ?? '';
        }
      }
      finished.resolve(params.turn);
    }
    const item = params.item;
    if (!item || !['item/started', 'item/completed'].includes(method)) return;
    const summary = item.command ?? item.tool ?? item.name ?? item.query ?? item.path ?? item.agentPath ?? item.type;
    const input = subagentToolTypes.has(item.type) ? subagentInput(item) : undefined;
    if (method === 'item/started') {
      const phase = item.type === 'fileChange' ? 'editing' : item.type === 'reasoning' ? 'planning' : 'running';
      if (toolTypes.has(item.type)) {
        emit({ type: EVENT_TYPES.TOOL_START, tool: item.type, toolCallId: item.id, phase, summary, ...(input && { input }) });
      } else if (!ignoredActivityTypes.has(item.type)) {
        emit({ type: EVENT_TYPES.ACTIVITY, phase, label: summary });
      }
    } else if (toolTypes.has(item.type)) {
      const ok = !['failed', 'declined', 'interrupted', 'cancelled'].includes(item.status)
        && (item.exitCode ?? 0) === 0 && item.success !== false && !item.error;
      emit({ type: EVENT_TYPES.TOOL_END, tool: item.type, toolCallId: item.id, summary, ...(input && { input }), ok });
    } else if (item.type === 'agentMessage' && typeof item.text === 'string') {
      if (item.phase === 'final_answer') final = item.text;
      else if (item.phase || parseProgressMarker(item.text)) {
        if (item.phase === 'partial_answer') partial += item.text;
        emit({ type: EVENT_TYPES.PROGRESS_REPORT, text: item.text });
      }
      else unphased = item.text;
    }
  }

  const getOutput = () => final ?? (partial || unphased);
  const sandbox = ctx.sandbox === 'danger' ? 'danger-full-access' : ctx.sandbox ?? 'read-only';
  const sandboxPolicy = {
    'read-only': { type: 'readOnly' },
    'workspace-write': {
      type: 'workspaceWrite',
      writableRoots: ctx.sessionDir ? [ctx.cwd, ctx.sessionDir] : [ctx.cwd]
    },
    'danger-full-access': { type: 'dangerFullAccess' }
  }[sandbox];
  const executionParams = { cwd: ctx.cwd, model: ctx.model ?? null, approvalPolicy: 'never', sandbox };

  return runStdioRpc(ctx, {
    command, args: ['app-server'], spawnCommand, version: null,
    env: { ...process.env, ...(ctx.accountHome && { CODEX_HOME: ctx.accountHome }), ...ctx.env },
    onNotification, getOutput, getSessionId: () => sessionId,
    async onCancel(rpc) {
      if (!turnRequested || !sessionId) return;
      const id = turnId ?? await rpc.waitBriefly(activeTurn.promise, 150);
      if (id) await rpc.request('turn/interrupt', { threadId: sessionId, turnId: id });
    },
    async run(rpc) {
      await rpc.request('initialize', { clientInfo: { name: APP_NAME, title: APP_NAME, version: APP_VERSION } });
      ctx.signal?.throwIfAborted();
      rpc.notify('initialized', {});
      const thread = ctx.sessionId
        ? await rpc.request('thread/resume', { ...executionParams, threadId: ctx.sessionId })
        : await rpc.request('thread/start', executionParams);
      ctx.signal?.throwIfAborted();
      bind(thread?.thread?.id ?? thread?.threadId ?? sessionId);
      if (!sessionId) throw new Error('Codex did not return a thread ID');
      turnRequested = true;
      const started = await rpc.request('turn/start', {
        ...executionParams, sandboxPolicy, threadId: sessionId, effort: ctx.effort ?? null,
        input: [{ type: 'text', text: ctx.prompt, text_elements: [] }]
      });
      captureTurnId(started?.turn?.id);
      const turn = await finished.promise;
      const success = turn?.status === 'completed';
      const error = turn?.error ?? turnError ?? `Codex turn ${turn?.status ?? 'did not complete'}`;
      return { rawOutput: getOutput(), sessionId, exitCode: success ? 0 : 1, failure: success ? null : failureInfo(error) };
    }
  });
}
