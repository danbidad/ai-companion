import os from 'node:os';
import path from 'node:path';
import { APP_NAME, APP_VERSION } from '../contracts.mjs';
import { resolveBinary, spawnAgentProcess } from '../adapters/common.mjs';
import { runStdioRpc } from '../adapters/stdio-rpc.mjs';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs.mjs';
import { acquirePidLockSync } from '../utils/lock.mjs';
import { accountHomeFor } from './account-router.mjs';
import { resolveHomeDir } from './config.mjs';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 8000;
const CLAUDE_DEFAULT_MODELS = [
  { id: 'opus', name: 'Opus (latest)' },
  { id: 'sonnet', name: 'Sonnet (latest)' },
  { id: 'haiku', name: 'Haiku (latest)' }
];

export function modelsPath(homeDir = resolveHomeDir()) {
  return path.join(homeDir, 'models.json');
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string') {
    const id = entry.trim();
    return id ? { id, name: id } : null;
  }
  const id = typeof entry?.id === 'string' ? entry.id.trim()
    : typeof entry?.model === 'string' ? entry.model.trim()
    : typeof entry?.slug === 'string' ? entry.slug.trim()
    : '';
  if (!id) return null;
  const name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim()
    : typeof entry?.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim()
    : typeof entry?.display_name === 'string' && entry.display_name.trim() ? entry.display_name.trim()
    : id;
  return { id, name };
}

function dedupeModels(...groups) {
  const seen = new Map();
  for (const group of groups) {
    for (const raw of group ?? []) {
      const entry = normalizeModelEntry(raw);
      if (!entry) continue;
      if (!seen.has(entry.id)) {
        seen.set(entry.id, entry);
      } else if (seen.get(entry.id).name === entry.id && entry.name !== entry.id) {
        seen.set(entry.id, entry);
      }
    }
  }
  return [...seen.values()];
}

function configuredModelsForAgent(config, agentId) {
  const models = [];
  const defaultModel = config?.agents?.[agentId]?.defaultModel;
  if (typeof defaultModel === 'string' && defaultModel.trim()) models.push(defaultModel.trim());
  for (const role of Object.values(config?.roles ?? {})) {
    if (!role || typeof role !== 'object') continue;
    const roleAgent = role.agent ?? config?.defaultAgent ?? 'codex';
    if (roleAgent === agentId && typeof role.model === 'string' && role.model.trim()) {
      models.push(role.model.trim());
    }
  }
  for (const override of Object.values(config?.agents?.[agentId]?.roles ?? {})) {
    if (override && typeof override === 'object' && typeof override.model === 'string' && override.model.trim()) {
      models.push(override.model.trim());
    }
  }
  return models;
}

/**
 * Parse CLI model-listing text output into `{ id, name }` entries for a built-in agent.
 */
export function parseAgentModelsOutput(agentId, text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const entries = [];
  if (agentId === 'agy') {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [id, ...rest] = trimmed.split('\t');
      if (id && !/\s/.test(id)) entries.push({ id, name: rest.join(' ').trim() || id });
    }
    return dedupeModels(entries);
  }
  if (agentId === 'command-code') {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || /^(?:Available models|Pass the full id|cmdc\b|Docs:)/i.test(trimmed)) continue;
      const match = /^([a-z0-9][a-z0-9._/-]*(?::[a-z0-9._-]+)?)\s{2,}(.+)$/i.exec(trimmed);
      if (match) entries.push({ id: match[1], name: match[1] });
    }
    return dedupeModels(entries);
  }
  if (agentId === 'opencode') {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || /\s/.test(trimmed)) continue;
      if (trimmed.includes('/')) entries.push({ id: trimmed, name: trimmed });
    }
    return dedupeModels(entries);
  }
  return [];
}

function runCliCapture(command, args, { timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS, spawnCommand = spawnAgentProcess } = {}) {
  return new Promise(resolve => {
    let resolved = false;
    const done = value => {
      if (resolved) return;
      resolved = true;
      resolve(value);
    };
    const signal = AbortSignal.timeout(timeoutMs);
    let child;
    try {
      child = spawnCommand(command, args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return done({ ok: false, stdout: '' });
    }
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(0, 262_144); });
    child.once('error', () => done({ ok: false, stdout }));
    child.once('close', code => done({ ok: code === 0 && !signal.aborted, stdout }));
  });
}

async function discoverCodexModels({ config, timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS, spawnCommand } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Codex model/list timed out')), timeoutMs);
  timer.unref?.();
  try {
    if (resolveBinary('codex')) {
      const response = await runStdioRpc({ cwd: process.cwd(), signal: controller.signal }, {
        command: 'codex',
        args: ['app-server', '--stdio'],
        spawnCommand,
        version: null,
        ignoreNonJsonLines: true,
        getOutput: () => '',
        getSessionId: () => null,
        async run(rpc) {
          await rpc.request('initialize', {
            clientInfo: { name: APP_NAME, title: APP_NAME, version: APP_VERSION }
          });
          controller.signal.throwIfAborted();
          rpc.notify('initialized', {});
          const result = await rpc.request('model/list', {});
          return { ok: true, result };
        }
      });
      const list = response?.result?.data;
      if (response?.ok && Array.isArray(list) && list.length) {
        return { source: 'codex-rpc', models: dedupeModels(list) };
      }
    }
  } catch {
    // Fall back to local Codex models_cache.json below.
  } finally {
    clearTimeout(timer);
  }

  const candidateHomes = [
    process.env.CODEX_HOME,
    ...Object.values(config?.agents?.codex?.accounts ?? {}).map(accountHomeFor),
    path.join(os.homedir(), '.codex')
  ].filter(Boolean);
  for (const home of candidateHomes) {
    const cached = readJsonSafe(path.join(home, 'models_cache.json'));
    const visible = Array.isArray(cached?.models)
      ? cached.models.filter(model => model && model.visibility !== 'hide')
      : [];
    if (visible.length) return { source: 'codex-cache', models: dedupeModels(visible) };
  }
  return { source: 'config', models: [] };
}

function resolveCommandCodeBinary() {
  const primary = resolveBinary('command-code');
  if (primary) return primary;
  if (process.platform === 'win32') {
    const systemRoot = path.resolve(process.env.SystemRoot || 'C:\\Windows').toLowerCase() + path.sep;
    return resolveBinary('cmd', { accept: file => !file.toLowerCase().startsWith(systemRoot) });
  }
  return resolveBinary('cmd');
}

/**
 * Discover available models for a single agent and merge any models already referenced in `config`.
 */
export async function discoverAgentModels({ agentId, adapter, config, timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS, spawnCommand } = {}) {
  const configured = configuredModelsForAgent(config, agentId);
  let discovered = { source: 'config', models: [] };

  try {
    if (typeof adapter?.listModels === 'function') {
      const list = await adapter.listModels({ config, timeoutMs });
      if (Array.isArray(list) && list.length) discovered = { source: 'adapter', models: dedupeModels(list) };
    } else if (agentId === 'codex') {
      discovered = await discoverCodexModels({ config, timeoutMs, spawnCommand });
    } else if (agentId === 'agy') {
      const binary = resolveBinary('agy');
      if (binary) {
        const result = await runCliCapture(binary, ['models'], { timeoutMs, spawnCommand });
        const parsed = result.ok ? parseAgentModelsOutput('agy', result.stdout) : [];
        if (parsed.length) discovered = { source: 'agy-cli', models: parsed };
      }
    } else if (agentId === 'command-code') {
      const binary = resolveCommandCodeBinary();
      if (binary) {
        const result = await runCliCapture(binary, ['--list-models', '--no-auto-update'], { timeoutMs, spawnCommand });
        const parsed = result.ok ? parseAgentModelsOutput('command-code', result.stdout) : [];
        if (parsed.length) discovered = { source: 'command-code-cli', models: parsed };
      }
    } else if (agentId === 'opencode') {
      const binary = resolveBinary('opencode');
      if (binary) {
        const result = await runCliCapture(binary, ['models'], { timeoutMs, spawnCommand });
        const parsed = result.ok ? parseAgentModelsOutput('opencode', result.stdout) : [];
        if (parsed.length) discovered = { source: 'opencode-cli', models: parsed };
      }
    } else if (agentId === 'claude') {
      const claudeSettings = readJsonSafe(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'));
      const active = typeof claudeSettings?.model === 'string' ? [claudeSettings.model] : [];
      discovered = { source: 'claude-defaults', models: dedupeModels(CLAUDE_DEFAULT_MODELS, active) };
    }
  } catch {
    // Discovery failures fall back cleanly to configured models.
  }

  return {
    source: discovered.source,
    updatedAt: new Date().toISOString(),
    models: dedupeModels(discovered.models, configured)
  };
}

export function loadModels({ homeDir = resolveHomeDir() } = {}) {
  const data = readJsonSafe(modelsPath(homeDir));
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.agents || typeof data.agents !== 'object') {
    return null;
  }
  return data;
}

export function saveModels(catalog, { homeDir = resolveHomeDir() } = {}) {
  const file = modelsPath(homeDir);
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring models lock: ' + file);
  try {
    atomicWriteJsonSync(file, catalog, { mode: 0o600 });
    return catalog;
  } finally {
    release();
  }
}

function withMeta(catalog, homeDir, exists) {
  return {
    path: modelsPath(homeDir),
    exists,
    updatedAt: catalog?.updatedAt ?? null,
    agents: catalog?.agents ?? {}
  };
}

/**
 * Refresh and persist the model catalog in `models.json` for all registered agents or a single `agentId`.
 */
export async function refreshModelsCatalog({
  homeDir = resolveHomeDir(), registry, config = {}, agentId, discover = discoverAgentModels
} = {}) {
  const existing = loadModels({ homeDir }) ?? { updatedAt: null, agents: {} };
  const adapters = registry ? await registry.list() : [];
  const adapterMap = new Map(adapters.map(adapter => [adapter.id, adapter]));
  const ids = agentId
    ? [agentId]
    : [...new Set([...adapterMap.keys(), ...Object.keys(config?.agents ?? {})])].sort();

  const entries = await Promise.all(ids.map(async id => [
    id,
    await discover({ agentId: id, adapter: adapterMap.get(id), config, homeDir })
  ]));

  const next = {
    updatedAt: new Date().toISOString(),
    agents: {
      ...existing.agents,
      ...Object.fromEntries(entries)
    }
  };
  saveModels(next, { homeDir });
  return withMeta(next, homeDir, true);
}

/**
 * Return the saved `models.json` catalog, or discover and persist it once when missing.
 */
export async function getModelsCatalog({
  homeDir = resolveHomeDir(), registry, config = {}, discover = discoverAgentModels
} = {}) {
  const cached = loadModels({ homeDir });
  if (cached) return withMeta(cached, homeDir, true);
  return refreshModelsCatalog({ homeDir, registry, config, discover });
}
