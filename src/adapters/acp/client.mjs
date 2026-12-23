import { realpathSync } from 'node:fs';
import path from 'node:path';
import { EVENT_TYPES, summarizeToolEvent } from '../../contracts.mjs';
import { runStdioRpc } from '../stdio-rpc.mjs';

const writableKinds = new Set(['read', 'search', 'edit', 'move', 'think']);
const terminalToolStatus = new Set(['completed', 'failed', 'cancelled']);

function selectOption(settings, category, ids) {
  return settings?.configOptions?.find(option => option?.type === 'select'
    && (option.category === category || ids.includes(option.id)));
}

function optionValues(option) {
  return (option?.options ?? []).flatMap(choice => Array.isArray(choice?.options) ? choice.options : [choice]);
}

async function applySessionSettings(rpc, sessionId, settings, ctx) {
  const warn = (setting, value) => ctx.emit?.({ type: EVENT_TYPES.WARNING,
    text: `ACP agent did not offer ${setting} '${value}'. Using its session default.` });
  const set = async (option, value) => rpc.request('session/set_config_option', { sessionId, configId: option.id, value });
  if (ctx.model) {
    const model = selectOption(settings, 'model', ['model']);
    if (model) {
      if (model.currentValue !== ctx.model) {
        if (optionValues(model).some(option => option?.value === ctx.model)) {
          const updated = await set(model, ctx.model);
          if (updated?.configOptions) settings = { ...settings, configOptions: updated.configOptions };
        } else warn('model', ctx.model);
      }
    } else if (settings?.models?.currentModelId !== ctx.model) {
      if (settings?.models?.availableModels?.some(option => option?.modelId === ctx.model)) {
        await rpc.request('session/set_model', { sessionId, modelId: ctx.model });
      } else warn('model', ctx.model);
    }
  }
  if (ctx.effort) {
    const effort = selectOption(settings, 'thought_level', ['effort', 'thinking', 'reasoning_effort', 'variant']);
    if (effort?.currentValue !== ctx.effort) {
      if (optionValues(effort).some(option => option?.value === ctx.effort)) await set(effort, ctx.effort);
      else warn('effort', ctx.effort);
    }
  }
}

async function initializeAcp(rpc) {
  const info = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: {}, terminal: false } });
  if (info?.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${info?.protocolVersion}`);
  return info;
}

export async function checkAcpConnection(ctx, launch) {
  const result = await runStdioRpc(ctx, {
    ...launch, getOutput: () => '', getSessionId: () => null,
    async run(rpc) {
      const { agentInfo } = await initializeAcp(rpc);
      return { available: true, version: agentInfo?.version };
    }
  });
  return result.available ? result : { available: false, reason: result.failure?.message };
}

export async function listAcpModels(ctx, { command, args, env, spawnCommand }) {
  const result = await runStdioRpc(ctx, {
    command, args, env, spawnCommand, getOutput: () => '', getSessionId: () => null,
    async run(rpc) {
      await initializeAcp(rpc);
      ctx.signal?.throwIfAborted();
      const session = await rpc.request('session/new', { cwd: ctx.cwd, mcpServers: [] });
      const configured = optionValues(selectOption(session, 'model', ['model']))
        .filter(option => typeof option?.value === 'string' && option.value.trim())
        .map(option => ({ id: option.value, name: option.name }));
      if (configured.length) return configured;
      return (session?.models?.availableModels ?? [])
        .filter(model => typeof model?.modelId === 'string' && model.modelId.trim())
        .map(model => ({ id: model.modelId, name: model.name }));
    }
  });
  return Array.isArray(result) ? result : [];
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isSessionRead(sessionDir, toolCall) {
  const { kind, locations } = toolCall ?? {};
  if (!sessionDir || (kind !== 'read' && kind !== 'search') || !Array.isArray(locations) || !locations.length) return false;
  try {
    const root = realpathSync.native(sessionDir);
    return locations.every(location => {
      const target = location?.path;
      return typeof target === 'string' && path.isAbsolute(target) && isInside(sessionDir, target)
        && isInside(root, realpathSync.native(target));
    });
  } catch {
    return false;
  }
}

function permissionOutcome({ sandbox, sessionDir }, params) {
  const kind = params.toolCall?.kind;
  const allow = sandbox === 'danger' || (sandbox === 'workspace-write' && (!kind || writableKinds.has(kind)));
  const options = Array.isArray(params.options) ? params.options : [];
  // A path-scoped exception must not grant persistent permission to the entire tool.
  const sessionReadOnce = !allow && isSessionRead(sessionDir, params.toolCall)
    ? options.find(option => option.kind === 'allow_once') : undefined;
  const decision = allow ? 'allow' : 'reject';
  const selected = sessionReadOnce ?? options.find(option => option.kind === decision + '_once')
    ?? options.find(option => option.kind === decision + '_always');
  return { outcome: selected
    ? { outcome: 'selected', optionId: selected.optionId }
    : { outcome: 'cancelled' } };
}

export function executeAcp(ctx, { command, args = [], env, spawnCommand, resume = true }) {
  let sessionId = ctx.sessionId ?? null;
  const segments = [];
  let currentSegment = '';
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

  // Agent message chunks are fragmentary; surface each completed line as-is
  // so the activity view shows the exact text instead of a generic label.
  function progress(line) {
    if (!line.trim()) return;
    lastActivityKey = null;
    emit({ type: EVENT_TYPES.PROGRESS_REPORT, text: line });
  }

  function flushSegment() {
    if (progressLine) {
      progress(progressLine);
      progressLine = '';
    }
    if (currentSegment) {
      segments.push(currentSegment);
      currentSegment = '';
    }
  }

  function getOutput() {
    if (currentSegment.trim()) return currentSegment;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i].trim()) return segments[i];
    }
    return currentSegment || segments[segments.length - 1] || '';
  }

  function update(method, params) {
    if (!prompting || method !== 'session/update' || (params.sessionId && params.sessionId !== sessionId)) return;
    const update = params.update;
    if (!update) return;
    const type = update.sessionUpdate;
    if (type === 'agent_message_chunk' && typeof update.content?.text === 'string') {
      const text = update.content.text;
      currentSegment += text;
      const lines = (progressLine + text).split(/\r?\n/);
      progressLine = lines.pop();
      for (const line of lines) progress(line);
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      const id = update.toolCallId;
      const previous = tools.get(id);
      const tool = update.name ?? previous?.tool ?? update.title ?? update.kind ?? 'tool';
      const summary = update.title ?? previous?.summary ?? tool;
      const done = terminalToolStatus.has(update.status);
      if (!previous) {
        flushSegment();
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.TOOL_START, tool, toolCallId: id, phase: 'running', summary, input: update.rawInput });
      } else if (!done && summary !== previous.summary) {
        emitActivity('running', summarizeToolEvent(
          { tool, toolCallId: id, summary, input: update.rawInput }, { includeDetail: false }));
      }
      if (done && !previous?.done) {
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.TOOL_END, tool, toolCallId: id, summary, input: update.rawInput, ok: update.status === 'completed' });
      }
      tools.set(id, { tool, summary, done: done || previous?.done });
    } else if (type === 'plan' || type === 'plan_update') {
      const text = update.entries?.map(entry => entry.content).filter(Boolean).join('\n');
      if (text) {
        lastActivityKey = null;
        emit({ type: EVENT_TYPES.PROGRESS_REPORT, text });
      }
    } else if (type === 'agent_thought_chunk') {
      flushSegment();
      emitActivity('planning', 'Thinking');
    }
  }

  return runStdioRpc(ctx, {
    command, args, env, spawnCommand,
    getOutput, getSessionId: () => sessionId, onNotification: update,
    onRequest(method, params) {
      if (method === 'session/request_permission') {
        if (ctx.signal?.aborted || (sessionId && params.sessionId && params.sessionId !== sessionId)) {
          return { outcome: { outcome: 'cancelled' } };
        }
        return permissionOutcome(ctx, params);
      }
    },
    async onCancel(rpc) {
      if (!sessionId) return;
      await rpc.notifyAndFlush('session/cancel', { sessionId });
      if (promptRequest) await rpc.waitBriefly(promptRequest, 150);
    },
    async run(rpc) {
      const info = await initializeAcp(rpc);
      ctx.signal?.throwIfAborted();
      const params = { cwd: ctx.cwd, mcpServers: [] };
      let settings;
      if (sessionId) {
        if (!resume || info.agentCapabilities?.loadSession === false) throw new Error('ACP agent does not support session loading');
        settings = await rpc.request('session/load', { ...params, sessionId });
      } else {
        settings = await rpc.request('session/new', params);
        sessionId = settings?.sessionId ?? null;
      }
      ctx.signal?.throwIfAborted();
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('ACP agent did not return a session ID');
      emit({ type: EVENT_TYPES.SESSION_BOUND, sessionId, transport: 'stdio' });
      ctx.signal?.throwIfAborted();
      if (settings?.configOptions || settings?.models || !ctx.sessionId) {
        await applySessionSettings(rpc, sessionId, settings, ctx);
      }
      ctx.signal?.throwIfAborted();
      prompting = true;
      promptRequest = rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: ctx.prompt }] });
      const result = await promptRequest;
      flushSegment();
      const rawOutput = getOutput();
      if (result?.stopReason === 'cancelled' || result?.stopReason === 'refusal') {
        return { rawOutput, sessionId, exitCode: 1, failure: { message: `ACP prompt stopped: ${result.stopReason}`, rawInfo: result } };
      }
      return { rawOutput, sessionId, exitCode: 0, failure: null };
    }
  });
}
