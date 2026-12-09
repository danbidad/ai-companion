import { createLineSplitter, failureInfo, spawnAgentProcess, terminateProcessTree } from './common.mjs';

async function waitBriefly(promise, timeout = 250) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, timeout); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runStdioRpc(ctx, {
  command, args, env, spawnCommand = spawnAgentProcess, version = '2.0', ignoreNonJsonLines = false,
  onNotification, onRequest, onCancel, run, getSessionId, getOutput
}) {
  const pending = new Map();
  let nextId = 1;
  let child;
  let closed;
  let connectionError;
  let stderr = '';
  const lost = Promise.withResolvers();
  const cancelled = Promise.withResolvers();

  function disconnect(error) {
    if (connectionError) return;
    connectionError = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    lost.resolve(error);
  }

  function serialize(message) {
    if (connectionError) throw connectionError;
    return JSON.stringify(version ? { jsonrpc: version, ...message } : message) + '\n';
  }

  const rpc = {
    request(method, params) {
      const id = nextId++;
      const deferred = Promise.withResolvers();
      pending.set(id, deferred);
      try { child.stdin.write(serialize({ id, method, params })); }
      catch (error) {
        pending.delete(id);
        deferred.reject(error);
      }
      return deferred.promise;
    },
    notify(method, params) { child.stdin.write(serialize({ method, params })); },
    notifyAndFlush(method, params) {
      return new Promise((resolve, reject) => {
        child.stdin.write(serialize({ method, params }), error => error ? reject(error) : resolve());
      });
    },
    waitBriefly
  };

  const abort = () => {
    cancelled.resolve(ctx.signal.reason ?? new Error('Agent execution aborted'));
  };

  try {
    ctx.signal?.throwIfAborted();
    child = spawnCommand(command, args, { cwd: ctx.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdoutLines = createLineSplitter(line => {
      if (!line.trim() || connectionError) return;
      ctx.logRaw?.(line);
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        if (ignoreNonJsonLines) return;
        disconnect(error);
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        if (ignoreNonJsonLines) return;
        disconnect(new Error('Expected JSON-RPC object'));
        return;
      }
      try {
        if (message.method && message.id !== undefined) {
          const result = onRequest?.(message.method, message.params ?? {});
          child.stdin.write(serialize(result === undefined
            ? { id: message.id, error: { code: -32601, message: `Unsupported method ${message.method}` } }
            : { id: message.id, result }));
        } else if (message.method) {
          onNotification?.(message.method, message.params ?? {});
        } else {
          const entry = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) entry?.reject(message.error);
          else entry?.resolve(message.result);
        }
      } catch (error) {
        disconnect(error);
      }
    });
    const stderrLines = createLineSplitter(line => ctx.logRaw?.(line));
    child.stdout.on('data', stdoutLines);
    child.stdout.on('end', stdoutLines.end);
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-8192);
      stderrLines(chunk);
    });
    child.stderr.on('end', stderrLines.end);
    child.stdin.on('error', disconnect);
    child.once('error', disconnect);
    closed = new Promise(resolve => child.once('close', (code, signal) => {
      disconnect(new Error(stderr.trim() || `${command} exited before the protocol completed (${code ?? signal})`));
      resolve(true);
    }));
    ctx.signal?.addEventListener('abort', abort, { once: true });
    if (ctx.signal?.aborted) abort();
    return await Promise.race([
      run(rpc),
      lost.promise.then(error => { throw error; }),
      cancelled.promise.then(error => { throw error; })
    ]);
  } catch (error) {
    if (child && ctx.signal?.aborted) {
      await waitBriefly(Promise.resolve().then(() => onCancel?.(rpc)).catch(() => {}), 500);
    }
    return {
      rawOutput: getOutput(), sessionId: getSessionId(), exitCode: ctx.signal?.aborted ? 130 : 1,
      failure: failureInfo(typeof error === 'object' && error?.message ? error : String(error))
    };
  } finally {
    ctx.signal?.removeEventListener('abort', abort);
    if (child && closed) {
      if (ctx.signal?.aborted) terminateProcessTree(child);
      if (!child.stdin.destroyed) child.stdin.end();
      const exited = await waitBriefly(closed, 100);
      if (!exited || process.platform !== 'win32') terminateProcessTree(child);
      await closed;
    }
  }
}
