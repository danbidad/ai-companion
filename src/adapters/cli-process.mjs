import { EVENT_TYPES } from '../contracts.mjs';
import { createLineSplitter, failureInfo, spawnAgentProcess, terminateProcessTree } from './common.mjs';

export async function runCli(ctx, {
  command, args, env, input, onLine, spawnCommand = spawnAgentProcess, transport = 'cli'
}) {
  let sessionId = ctx.sessionId ?? null;
  let bound = false;
  let rawOutput;
  let fallback = '';
  let failure = null;
  let metadata;
  let stderr = '';
  let child;

  function bind(id) {
    if (typeof id !== 'string' || !id || (bound && sessionId === id)) return;
    sessionId = id;
    bound = true;
    ctx.emit?.({ type: EVENT_TYPES.SESSION_BOUND, sessionId, transport });
  }

  const abort = () => terminateProcessTree(child);
  try {
    ctx.signal?.throwIfAborted();
    child = spawnCommand(command, args, { cwd: ctx.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdoutLines = createLineSplitter(line => {
      ctx.logRaw?.(line);
      if (!onLine) return;
      try {
        const parsed = onLine(line);
        if (!parsed) return;
        bind(parsed.sessionId);
        for (const event of parsed.events ?? []) {
          if (event.type !== EVENT_TYPES.SESSION_BOUND) ctx.emit?.(event);
        }
        if (parsed.text) fallback += parsed.text;
        if (parsed.output !== undefined) rawOutput = parsed.output;
        if (parsed.failure) failure = parsed.failure;
        if (parsed.metadata) metadata = parsed.metadata;
      } catch (error) {
        failure = failureInfo(error);
        terminateProcessTree(child);
      }
    });
    const stderrLines = createLineSplitter(line => ctx.logRaw?.(line));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (!onLine) rawOutput = (rawOutput ?? '') + chunk;
      stdoutLines(chunk);
    });
    child.stdout.on('end', stdoutLines.end);
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-8192);
      stderrLines(chunk);
    });
    child.stderr.on('end', stderrLines.end);
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') failure ??= failureInfo(error);
    });
    child.once('error', error => { failure ??= failureInfo(error); });
    const closed = new Promise(resolve => child.once('close', resolve));
    ctx.signal?.addEventListener('abort', abort, { once: true });
    if (ctx.signal?.aborted) abort();
    child.stdin.end(input);
    const code = await closed;
    if (ctx.signal?.aborted) {
      return { rawOutput: rawOutput ?? fallback, sessionId, exitCode: 130, failure: failureInfo(ctx.signal.reason ?? 'Agent execution aborted') };
    }
    const exitCode = code || (failure || code === null ? 1 : 0);
    if (exitCode !== 0) failure ??= failureInfo(stderr.trim() || rawOutput || `${command} exited with ${exitCode}`);
    if (failure && stderr.trim()) failure.rawInfo = { detail: failure.rawInfo, stderr: stderr.trim() };
    return { rawOutput: rawOutput ?? fallback, sessionId, exitCode, failure, ...(metadata && { metadata }) };
  } catch (error) {
    return { rawOutput: rawOutput ?? fallback, sessionId, exitCode: ctx.signal?.aborted ? 130 : 1, failure: failureInfo(error) };
  } finally {
    ctx.signal?.removeEventListener('abort', abort);
  }
}

export function parseJsonLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}
