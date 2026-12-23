import { AGY_AUTH_MODES, DEFAULT_AGY_AUTH_MODE, isValidAgyAuthMode, normalizeAgyAuthMode, resolveAgyAccountEnv, resolveAgyAccountUnset } from '../adapters/agy/quota.mjs';
import { syncAgyHomeForShell } from '../adapters/agy/home.mjs';
import { TASK_STATUS, isToolEvent, summarizeToolEvent } from '../contracts.mjs';
import { discoverDefaultAccount, matchingAccountHomes } from '../core/account-router.mjs';

export const taskIdOf = task => task.taskId ?? task.id;
export const isRunning = task => [TASK_STATUS.STARTING, TASK_STATUS.RUNNING].includes(task?.status);
export const hasWarning = task => Boolean(task.warningCount || task.lastWarning);
export const isFailed = task => [TASK_STATUS.FAILED, TASK_STATUS.LOST].includes(task.status);
export const isTaskId = value => typeof value === 'string' && /^[\w-]+$/.test(value);
export const resultForRun = (task, result) =>
  task?.runCount != null && result?.runNumber != null && result.runNumber !== task.runCount ? null : result;

export function createServices(deps) {
  let homePromise;
  let configPromise;
  let registryPromise;
  const configApi = () => deps.configApi ?? import('../core/config.mjs');
  const runtime = () => deps.workerRuntime ?? import('../core/worker-runtime.mjs');
  const home = () => homePromise ??= Promise.resolve(deps.homeDir).then(async homeDir =>
    homeDir ?? (deps.resolveHomeDir ?? (await configApi()).resolveHomeDir)());
  const config = () => configPromise ??= Promise.resolve().then(async () => {
    if (deps.config !== undefined) return deps.config;
    const load = deps.loadConfig ?? (await configApi()).loadConfig;
    return load({ homeDir: await home() });
  });
  async function buildRegistry() {
    if (deps.registry) return deps.registry;
    const [create, homeDir, currentConfig] = await Promise.all([
      deps.createAdapterRegistry ?? import('../adapters/registry.mjs').then(module => module.createAdapterRegistry),
      home(), config()
    ]);
    const registered = await create({ homeDir, config: currentConfig });
    await registered.loadExternal();
    return registered;
  }
  const registry = () => registryPromise ??= buildRegistry();

  function invalidateConfig() {
    configPromise = undefined;
    registryPromise = undefined;
  }

  return {
    home,
    config,
    invalidateConfig,
    configApi,
    registry,
    store: () => deps.store ?? import('../core/store.mjs'),
    runtime,
    async getConfig() {
      if (deps.getConfig) return deps.getConfig();
      return (await configApi()).getConfigMeta({ homeDir: await home() });
    },
    async saveConfig(nextConfig) {
      if (deps.saveConfig) {
        const meta = await deps.saveConfig(nextConfig);
        invalidateConfig();
        return meta;
      }
      const { saveUserConfig, getConfigMeta } = await configApi();
      const homeDir = await home();
      saveUserConfig(nextConfig, { homeDir });
      invalidateConfig();
      return getConfigMeta({ homeDir });
    },
    async resetConfig() {
      if (deps.resetConfig) {
        const meta = await deps.resetConfig();
        invalidateConfig();
        return meta;
      }
      const { initConfig, getConfigMeta } = await configApi();
      const homeDir = await home();
      initConfig({ homeDir, force: true });
      invalidateConfig();
      return getConfigMeta({ homeDir });
    },
    async roles() {
      if (deps.getRoles) return deps.getRoles();
      const list = deps.listRoles ?? (await configApi()).listRoles;
      return list(await config());
    },
    async agents({ connections = false } = {}) {
      if (deps.getAgents) return deps.getAgents();
      const [registered, currentConfig] = await Promise.all([registry(), config()]);
      const availability = await registered.checkAllAvailability({ connection: connections });
      return Promise.all((await registered.list()).map(async adapter => {
        const id = typeof adapter === 'string' ? adapter : adapter.id;
        const entry = typeof adapter === 'string' ? await registered.get(id) : adapter;
        const status = Array.isArray(availability)
          ? availability.find(item => (item.id ?? item.agent) === id)
          : (availability instanceof Map ? availability.get(id) : availability?.[id]);
        const defaultAccount = discoverDefaultAccount({ agentId: id, adapter: entry });
        if (defaultAccount && id !== 'agy') {
          const matchingHomes = matchingAccountHomes(currentConfig?.agents?.[id]?.accounts, defaultAccount.home);
          if (matchingHomes.length) defaultAccount.matchingHomes = matchingHomes;
        }
        return { id, displayName: entry.displayName, kind: entry.kind, capabilities: entry.capabilities,
          ...(connections ? { connection: entry.connection, nativeConnection: registered.nativeConnection?.(id) } : {}),
          ...(defaultAccount ? { defaultAccount } : {}),
          ...(id === 'agy' ? { accountAuthModes: AGY_AUTH_MODES } : {}), ...status };
      }));
    },
    async testAgentConnection(id, { definition, executable }) {
      let adapter;
      if (definition) {
        const { validateAdapterDefinition } = await configApi();
        const { createDeclarativeAdapter } = await import('../adapters/declarative/index.mjs');
        validateAdapterDefinition(definition);
        if (definition.id !== id) throw new TypeError('Connection agent ID does not match the selected agent.');
        adapter = createDeclarativeAdapter(definition);
      } else if (executable !== undefined) {
        const { validateConfig } = await configApi();
        const { createNativeAdapter } = await import('../adapters/registry.mjs');
        validateConfig({ agents: { [id]: { executable } } });
        adapter = createNativeAdapter(id, executable);
      } else {
        adapter = (await registry()).get(id);
      }
      if (!adapter) throw new TypeError('Unknown agent: ' + id);
      const availability = await (adapter.checkConnection ? adapter.checkConnection() : adapter.checkAvailability());
      return { id, ...availability, capabilities: adapter.capabilities };
    },
    async openAccountShell(id, { alias, home: accountHome, authMode = DEFAULT_AGY_AUTH_MODE, definition } = {}) {
      const resolvedAlias = typeof alias === 'string' && alias.trim() ? alias.trim() : 'account';
      const launch = async options => {
        const open = deps.openAccountShell ?? (await import('../cli/shell.mjs')).openAccountTerminal;
        await open(options);
      };
      if (id === 'agy') {
        if (!isValidAgyAuthMode(authMode)) throw new TypeError('agy authMode must be unified, isolated or file.');
        if (accountHome != null && typeof accountHome !== 'string') throw new TypeError('Invalid AGY account home.');
        const profile = { authMode, home: accountHome };
        const linkWarnings = await syncAgyHomeForShell(profile, deps.elevateAgyHomeLinks);
        const env = resolveAgyAccountEnv(profile);
        const unset = resolveAgyAccountUnset(profile);
        await launch({ agentId: id, alias: resolvedAlias, env, unset });
        return { ok: true, agent: id, alias: resolvedAlias, authMode: normalizeAgyAuthMode(profile), env, unset,
          ...(linkWarnings.length && { linkWarnings }) };
      }
      if (typeof accountHome !== 'string' || !accountHome.trim()) {
        throw new TypeError('Account home directory is required.');
      }
      let adapter;
      if (definition) {
        const { validateAdapterDefinition } = await configApi();
        const { createDeclarativeAdapter } = await import('../adapters/declarative/index.mjs');
        validateAdapterDefinition(definition);
        if (definition.id !== id) throw new TypeError('Connection agent ID does not match the selected agent.');
        adapter = createDeclarativeAdapter(definition);
      } else {
        adapter = (await registry()).get(id);
      }
      if (!adapter) throw new TypeError('Unknown agent: ' + id);
      if (!adapter.resolveAccountEnv) {
        throw new TypeError(`Adapter '${id}' does not define an account environment.`);
      }
      const path = await import('node:path');
      const resolvedHome = path.resolve(accountHome.trim());
      const env = adapter.resolveAccountEnv({ alias: resolvedAlias, home: resolvedHome });
      if (!env || !Object.keys(env).length) {
        throw new TypeError(`Adapter '${id}' does not define an account environment.`);
      }
      await launch({ agentId: id, alias: resolvedAlias, env, unset: [] });
      return { ok: true, agent: id, alias: resolvedAlias, home: resolvedHome, env };
    },
    async models() {
      if (deps.getModels) return deps.getModels();
      const [registered, homeDir, currentConfig, { getModelsCatalog }] = await Promise.all([
        registry(), home(), config(), import('../core/models.mjs')
      ]);
      return getModelsCatalog({ homeDir, registry: registered, config: currentConfig });
    },
    async refreshModels(agentId) {
      if (deps.refreshModels) return deps.refreshModels(agentId);
      const [registered, homeDir, currentConfig, { refreshModelsCatalog }] = await Promise.all([
        registry(), home(), config(), import('../core/models.mjs')
      ]);
      if (agentId && !registered.has(agentId) && !Object.hasOwn(currentConfig.agents ?? {}, agentId)) {
        throw new Error(`Unknown agent: ${agentId}`);
      }
      return refreshModelsCatalog({ homeDir, registry: registered, config: currentConfig, agentId });
    },
    async quotas(agent) {
      if (deps.getQuota) return deps.getQuota(agent);
      const [registered, homeDir, currentConfig] = await Promise.all([registry(), home(), config()]);
      const adapters = agent ? [await registered.get(agent)] : await registered.list();
      if (agent && !adapters[0]) throw new Error(`Unknown agent: ${agent}`);
      const summarize = deps.getAgentQuotaSummary ?? (await import('../core/account-router.mjs')).getAgentQuotaSummary;
      const options = { homeDir, config: currentConfig };
      return Promise.all(adapters.map(async entry => {
        const adapter = typeof entry === 'string' ? await registered.get(entry) : entry;
        return summarize({ ...options, agentId: adapter.id, adapter });
      }));
    },
    async cancel(taskId, reason) {
      const cancel = deps.cancelTask ?? (await runtime()).cancelTask;
      return cancel(taskId, { homeDir: await home(), reason });
    }
  };
}

export function unpackEvents(value) {
  return Array.isArray(value) ? value : value?.events ?? [];
}

function publicEvent(event, summarize = false) {
  if (!isToolEvent(event)) return event;
  const { type, taskId, timestamp, run, tool, toolCallId, ok } = event;
  // Tool details stay hidden from list consumers by default; the dashboard
  // opts in to the one-line summary (tool name plus brief detail).
  const summary = summarize ? summarizeToolEvent(event) : '';
  return { type, taskId, timestamp, run, ...(tool !== undefined && { tool }), toolCallId, ok,
    ...(summary && { summary }) };
}

export async function readEventChanges(store, taskId, homeDir, cursor, { summarize = false } = {}) {
  const options = cursor?.offset === undefined ? { homeDir } : { homeDir, fromOffset: cursor.offset };
  const value = await readOptional((id, opts) => store.readEvents(id, opts), taskId, options);
  const events = unpackEvents(value);
  const toPublic = event => publicEvent(event, summarize);
  // The core exposes a byte cursor. An injected store can also return an ordered event array.
  if (Number.isSafeInteger(value?.nextOffset)) return { events: events.map(toPublic), cursor: { offset: value.nextOffset }, reset: !cursor };
  const last = cursor?.count ? JSON.stringify(events[cursor.count - 1]) : undefined;
  const reset = !cursor || last !== cursor.last;
  return { events: events.slice(reset ? 0 : cursor.count ?? 0).map(toPublic), reset,
    cursor: { count: events.length, last: JSON.stringify(events.at(-1)) } };
}

export async function recentEvents(store, taskId, { homeDir, limit, summarize = false }) {
  if (limit === 0) return [];
  const events = unpackEvents(await readOptional((id, options) => store.readEvents(id, options), taskId, { homeDir }));
  const sliced = limit === undefined ? events : events.slice(-limit);
  return sliced.map(event => publicEvent(event, summarize));
}

export async function readOptional(read, ...args) {
  try {
    return (await read(...args)) ?? null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
