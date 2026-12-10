import { hasAccountProfiles, isAccountDisabled, resolveEffectiveAccounts, selectAccount } from './account-router.mjs';
import { resolveExecutionPlan } from './config.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * List agent IDs that define a role override for `role`, excluding `excludeAgent`.
 */
export function listRoleOverrideAgents(config, role, excludeAgent = null) {
  if (!role || !isObject(config?.agents)) return [];
  const candidates = Object.entries(config.agents)
    .filter(([id, entry]) =>
      id !== excludeAgent
      && isObject(entry)
      && isObject(entry.roles)
      && Object.hasOwn(entry.roles, role)
      && isObject(entry.roles[role])
    )
    .map(([id]) => id);
  if (config.defaultAgent && candidates.includes(config.defaultAgent)) {
    return [config.defaultAgent, ...candidates.filter(id => id !== config.defaultAgent)];
  }
  return candidates;
}

async function checkAgentUsable({
  agentId,
  plan,
  config,
  registry,
  homeDir,
  explicitPool = false,
  explicitExclude = false,
  explicitAccount = false,
  checkAvailability,
  resolveAccounts = resolveEffectiveAccounts,
  selectAccountFn = selectAccount
}) {
  const adapter = registry?.get?.(agentId);
  if (!adapter) return { usable: false, reason: 'missing_adapter' };

  let availability;
  try {
    availability = checkAvailability
      ? await checkAvailability(adapter, agentId)
      : await adapter.checkAvailability();
  } catch (error) {
    return { usable: false, reason: 'unavailable', error };
  }
  if (!availability?.available) {
    return { usable: false, reason: 'unavailable', availability };
  }

  if (plan.account && isAccountDisabled(config, agentId, plan.account)) {
    return { usable: false, reason: 'disabled_account' };
  }

  if (!adapter.quotaProvider && !adapter.capabilities?.multiAccount) {
    return { usable: true };
  }

  const accounts = resolveAccounts({ agentId, adapter, config });
  if (!hasAccountProfiles(config, agentId, accounts)) {
    return { usable: true };
  }

  if (plan.account) {
    if (!Object.hasOwn(accounts, plan.account)) {
      return explicitAccount ? { usable: true } : { usable: false, reason: 'unknown_account' };
    }
    try {
      await selectAccountFn({
        agentId,
        adapter,
        accounts: { [plan.account]: accounts[plan.account] },
        quotaCost5h: plan.quotaCost5h,
        config,
        homeDir,
        dryRun: true
      });
      return { usable: true };
    } catch (error) {
      if (/^No available accounts\./.test(error.message)) {
        return { usable: false, reason: 'no_quota', error };
      }
      throw error;
    }
  }

  try {
    await selectAccountFn({
      agentId,
      adapter,
      accounts,
      pool: plan.pool,
      exclude: plan.exclude,
      excludeOrchestrator: plan.excludeOrchestrator,
      quotaCost5h: plan.quotaCost5h,
      config,
      homeDir,
      dryRun: true
    });
    return { usable: true };
  } catch (error) {
    if (/^No available accounts\./.test(error.message)
      || /^Could not identify the orchestrator account/.test(error.message)) {
      return { usable: false, reason: 'no_quota', error };
    }
    if (!explicitPool && /^Invalid account pool\./.test(error.message)) {
      return { usable: false, reason: 'invalid_pool', error };
    }
    if (!explicitExclude && /^Invalid excluded account\./.test(error.message)) {
      return { usable: false, reason: 'invalid_exclude', error };
    }
    throw error;
  }
}

/**
 * Resolve an execution plan, falling back to an agent with a role override when
 * a role is invoked without an explicit agent and its primary agent is unavailable or out of quota.
 */
export async function resolveExecutionPlanAsync({
  config,
  registry,
  homeDir,
  checkAvailability,
  resolveAccounts,
  selectAccountFn,
  ...overrides
}) {
  const plan = resolveExecutionPlan({ config, ...overrides });
  const explicitAgent = typeof overrides.agent === 'string' && Boolean(overrides.agent.trim());
  if (plan.role === null || explicitAgent || !registry) {
    return plan;
  }

  const fallbackAgents = listRoleOverrideAgents(config, plan.role, plan.agent);
  if (!fallbackAgents.length) {
    return plan;
  }

  const explicitPool = overrides.pool !== undefined && overrides.pool !== null;
  const explicitExclude = overrides.exclude !== undefined && overrides.exclude !== null;
  const explicitAccount = overrides.account !== undefined && overrides.account !== null;
  const probeOptions = {
    config,
    registry,
    homeDir,
    explicitPool,
    explicitExclude,
    explicitAccount,
    checkAvailability,
    resolveAccounts,
    selectAccountFn
  };

  const primaryStatus = await checkAgentUsable({ ...probeOptions, agentId: plan.agent, plan });
  if (primaryStatus.usable) {
    return plan;
  }

  for (const candidateAgent of fallbackAgents) {
    const candidatePlan = resolveExecutionPlan({ config, ...overrides, agent: candidateAgent });
    const candidateStatus = await checkAgentUsable({ ...probeOptions, agentId: candidateAgent, plan: candidatePlan });
    if (candidateStatus.usable) {
      return candidatePlan;
    }
  }

  return plan;
}
