import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SANDBOX_MODES } from '../contracts.mjs';
import { resolveHomeDir } from '../core/config.mjs';
import { stripBom } from '../utils/fs.mjs';
import { createCommandCodeAdapter, createCopilotAdapter, createOpenCodeAdapter } from './acp/index.mjs';
import { createAgyAdapter } from './agy/index.mjs';
import { createClaudeAdapter } from './claude/index.mjs';
import { createCodexAdapter } from './codex/index.mjs';
import { createDeclarativeAdapter } from './declarative/index.mjs';

const nativeFactories = new Map([
  ['codex', createCodexAdapter], ['claude', createClaudeAdapter], ['agy', createAgyAdapter]
]);

export function createNativeAdapter(id, command = id) {
  const factory = nativeFactories.get(id);
  if (!factory) throw new TypeError(`No built-in connection for ${id}`);
  return { ...factory({ command }), connection: { type: 'native', command } };
}

function validateAdapter(adapter) {
  const caps = adapter?.capabilities;
  if (typeof adapter?.id !== 'string' || !adapter.id.trim() || typeof adapter.displayName !== 'string'
    || !['native', 'acp', 'cli', 'plugin'].includes(adapter.kind)
    || typeof adapter.checkAvailability !== 'function' || typeof adapter.execute !== 'function'
    || ['classifyFailure', 'resolveAccountEnv'].some(key => adapter[key] !== undefined && typeof adapter[key] !== 'function')
    || ['streaming', 'resume', 'multiAccount', 'quotaAware'].some(key => typeof caps?.[key] !== 'boolean')
    || !Array.isArray(caps?.sandboxModes) || !caps.sandboxModes.every(mode => SANDBOX_MODES.includes(mode))
    || (adapter.quotaProvider !== undefined && (
      (adapter.quotaProvider?.readServerUsageAsync !== undefined
        && typeof adapter.quotaProvider.readServerUsageAsync !== 'function')
      || typeof adapter.quotaProvider?.readAccountUsage !== 'function'
    ))) {
    throw new TypeError('Adapter does not implement the AgentAdapter contract');
  }
  return adapter;
}

export function createAdapterRegistry({
  homeDir = resolveHomeDir(),
  config = {}, warn = message => console.warn(message)
} = {}) {
  const builtins = [
    ...Array.from(nativeFactories.keys(), id => createNativeAdapter(id, config.agents?.[id]?.executable ?? id)),
    createCommandCodeAdapter(), createCopilotAdapter(), createOpenCodeAdapter(),
    createDeclarativeAdapter({ id: 'cline', displayName: 'Cline', type: 'acp', command: 'cline', args: ['--acp'] }),
    createDeclarativeAdapter({ id: 'kilo', displayName: 'Kilo Code', type: 'acp', command: 'kilo', args: ['acp'] })
  ];
  const adapters = new Map(builtins.map(adapter => [adapter.id, adapter]));
  const adapterDir = path.join(homeDir, 'adapters');
  const inline = new Map();
  const plugins = new Map();
  const jsonFiles = new Set();
  let loading;

  function register(raw, target = adapters) {
    const adapter = validateAdapter(raw);
    target.set(adapter.id, adapter);
  }

  function applyOverrides() {
    for (const adapter of inline.values()) register(adapter);
    for (const id of nativeFactories.keys()) {
      const agent = config.agents?.[id];
      if (agent?.useBuiltinConnection) register(createNativeAdapter(id, agent.executable ?? id));
    }
  }

  function files() {
    try {
      return readdirSync(adapterDir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();
    } catch (error) {
      if (error.code !== 'ENOENT') warn(`Could not scan adapters in ${adapterDir}: ${error.message}`);
      return [];
    }
  }

  function loadJson(names) {
    for (const name of names.filter(name => name.endsWith('.json'))) {
      if (jsonFiles.has(name)) continue;
      try {
        const definition = JSON.parse(stripBom(readFileSync(path.join(adapterDir, name), 'utf8')));
        register(createDeclarativeAdapter(definition));
        jsonFiles.add(name);
      } catch (error) {
        warn(`Could not load adapter ${name}: ${error.message}`);
      }
    }
  }

  const custom = config?.customAdapters ?? [];
  for (const [key, value] of Object.entries(custom)) {
    try {
      register(createDeclarativeAdapter(Array.isArray(custom) ? value : { id: key, ...value }), inline);
    } catch (error) {
      warn(`Could not load custom adapter ${key}: ${error.message}`);
    }
  }
  loadJson(files());
  applyOverrides();

  function loadExternal() {
    loading ??= (async () => {
      const names = files();
      loadJson(names);
      for (const name of names.filter(name => name.endsWith('.mjs'))) {
        if (plugins.has(name)) continue;
        try {
          const module = await import(pathToFileURL(path.join(adapterDir, name)).href);
          const definition = module.default ?? module.createAdapter;
          const adapter = typeof definition === 'function' ? await definition({ homeDir, config }) : definition;
          plugins.set(name, validateAdapter(adapter));
        } catch (error) {
          warn(`Could not load adapter ${name}: ${error.message}`);
        }
      }
      for (const name of names) {
        if (plugins.has(name)) register(plugins.get(name));
      }
      applyOverrides();
    })().finally(() => { loading = undefined; });
    return loading;
  }

  return {
    get: id => adapters.get(id),
    has: id => adapters.has(id),
    list: () => [...adapters.values()],
    listIds: () => [...adapters.keys()],
    nativeConnection: id => nativeFactories.has(id) ? { type: 'native', command: config.agents?.[id]?.executable ?? id } : undefined,
    loadExternal,
    async checkAllAvailability({ connection = false } = {}) {
      await loadExternal();
      return Object.fromEntries(await Promise.all([...adapters].map(async ([id, adapter]) => {
        try {
          return [id, await (connection && adapter.checkConnection ? adapter.checkConnection() : adapter.checkAvailability())];
        } catch (error) {
          return [id, { available: false, reason: error.message ?? String(error) }];
        }
      })));
    }
  };
}
