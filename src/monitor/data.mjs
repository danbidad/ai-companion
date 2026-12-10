import { TASK_STATUS } from '../contracts.mjs';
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
    async resetConfig({ importCodex }) {
      if (deps.resetConfig) {
        const meta = await deps.resetConfig({ importCodex });
        invalidateConfig();
        return meta;
      }
      const { initConfig, getConfigMeta } = await configApi();
      const homeDir = await home();
      initConfig({ homeDir, importCodex, force: true });
      invalidateConfig();
      return getConfigMeta({ homeDir });
    },
    async roles() {
      if (deps.getRoles) return deps.getRoles();
      const list = deps.listRoles ?? (await configApi()).listRoles;
      return list(await config());
    },
    async agents() {
      if (deps.getAgents) return deps.getAgents();
      const [registered, currentConfig] = await Promise.all([registry(), config()]);
      const availability = await registered.checkAllAvailability();
      return Promise.all((await registered.list()).map(async adapter => {
        const id = typeof adapter === 'string' ? adapter : adapter.id;
        const entry = typeof adapter === 'string' ? await registered.get(id) : adapter;
        const status = Array.isArray(availability)
          ? availability.find(item => (item.id ?? item.agent) === id)
          : (availability instanceof Map ? availability.get(id) : availability?.[id]);
        const defaultAccount = discoverDefaultAccount({ agentId: id, adapter: entry });
        if (defaultAccount) {
          const matchingHomes = matchingAccountHomes(currentConfig?.agents?.[id]?.accounts, defaultAccount.home);
          if (matchingHomes.length) defaultAccount.matchingHomes = matchingHomes;
        }
        return { id, displayName: entry.displayName, kind: entry.kind, capabilities: entry.capabilities,
          ...(defaultAccount ? { defaultAccount } : {}), ...status };
      }));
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

export async function readEventChanges(store, taskId, homeDir, cursor) {
  const options = cursor?.offset === undefined ? { homeDir } : { homeDir, fromOffset: cursor.offset };
  const value = await readOptional((id, opts) => store.readEvents(id, opts), taskId, options);
  const events = unpackEvents(value);
  // The core exposes a byte cursor. An injected store can also return an ordered event array.
  if (Number.isSafeInteger(value?.nextOffset)) return { events, cursor: { offset: value.nextOffset }, reset: !cursor };
  const last = cursor?.count ? JSON.stringify(events[cursor.count - 1]) : undefined;
  const reset = !cursor || last !== cursor.last;
  return { events: events.slice(reset ? 0 : cursor.count ?? 0), reset,
    cursor: { count: events.length, last: JSON.stringify(events.at(-1)) } };
}

export async function recentEvents(store, taskId, { homeDir, limit }) {
  if (limit === 0) return [];
  const events = unpackEvents(await readOptional((id, options) => store.readEvents(id, options), taskId, { homeDir }));
  return events.slice(-limit);
}

export async function readOptional(read, ...args) {
  try {
    return (await read(...args)) ?? null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
