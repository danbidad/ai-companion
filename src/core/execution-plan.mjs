import { createHash } from 'node:crypto';
import path from 'node:path';
import { SANDBOX_MODES } from '../contracts.mjs';
import { hasAccountProfiles, isAccountDisabled, resolveEffectiveAccounts, selectAccount } from './account-router.mjs';
import { resolveExecutionPlan, resolveHomeDir } from './config.mjs';
import { listTasks } from './store.mjs';
import { acquirePidLock } from '../utils/lock.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * List agent IDs that define a role override for `role`, excluding `excludeAgent`.
 */
async function checkAgentUsable({
  agentId,
  plan,
  config,
  registry,
  homeDir,
  explicitPool = false,
  explicitExclude = false,
  explicitAccount = false,
  rotation = false,
  requireRemainingQuota = false,
  checkAvailability,
  resolveAccounts = resolveEffectiveAccounts,
  selectAccountFn = selectAccount
}) {
  const adapter = registry?.get?.(agentId);
  if (!adapter) return { usable: false, reason: 'missing_adapter' };
  if (rotation && Array.isArray(adapter.capabilities?.sandboxModes) && !adapter.capabilities.sandboxModes.includes(plan.sandbox)) {
    return { usable: false, reason: 'unsupported_sandbox' };
  }

  let availability;
  try {
    availability = checkAvailability
      ? await checkAvailability(adapter, agentId)
      : await (rotation && adapter.checkConnection ? adapter.checkConnection() : adapter.checkAvailability());
  } catch (error) {
    return { usable: false, reason: 'unavailable', error };
  }
  if (!availability?.available) {
    return { usable: false, reason: 'unavailable', availability };
  }

  if (plan.account && isAccountDisabled(config, agentId, plan.account)) {
    return { usable: false, reason: 'disabled_account' };
  }

  const accountOptions = plan.account || plan.pool || plan.exclude || plan.excludeOrchestrator;
  const noAccountProfiles = () => rotation && accountOptions
    ? { usable: false, reason: 'no_account_profiles' } : { usable: true };
  if (!adapter.quotaProvider && !adapter.capabilities?.multiAccount) return noAccountProfiles();
  const accounts = resolveAccounts({ agentId, adapter, config });
  if (!hasAccountProfiles(config, agentId, accounts)) return noAccountProfiles();

  if (plan.account) {
    if (!Object.hasOwn(accounts, plan.account)) {
      return explicitAccount && !rotation ? { usable: true } : { usable: false, reason: 'unknown_account' };
    }
    try {
      const accountSelection = await selectAccountFn({
        agentId,
        model: plan.model,
        adapter,
        accounts: { [plan.account]: accounts[plan.account] },
        quotaCost5h: plan.quotaCost5h,
        requireRemainingQuota,
        config,
        homeDir,
        dryRun: true,
        allowExclusive: true
      });
      return { usable: true, accountSelection };
    } catch (error) {
      if (/^No available accounts\./.test(error.message)) {
        return { usable: false, reason: 'no_quota', error };
      }
      throw error;
    }
  }

  try {
    const accountSelection = await selectAccountFn({
      agentId,
      model: plan.model,
      adapter,
      accounts,
      pool: plan.pool,
      exclude: plan.exclude,
      excludeOrchestrator: plan.excludeOrchestrator,
      quotaCost5h: plan.quotaCost5h,
      requireRemainingQuota,
      config,
      homeDir,
      dryRun: true
    });
    return { usable: true, accountSelection };
  } catch (error) {
    if (/^No available accounts\./.test(error.message)
      || /^Could not identify the orchestrator account/.test(error.message)) {
      return { usable: false, reason: 'no_quota', error };
    }
    if ((!explicitPool || rotation) && /^Invalid account pool\./.test(error.message)) {
      return { usable: false, reason: 'invalid_pool', error };
    }
    if ((!explicitExclude || rotation) && /^Invalid excluded account\./.test(error.message)) {
      return { usable: false, reason: 'invalid_exclude', error };
    }
    throw error;
  }
}

function lastRoleSelection(role, homeDir) {
  return listTasks({ homeDir }).reduce((last, task) => {
    const selection = task.roleSelection;
    return selection?.role === role && selection.sequence > (last?.sequence ?? 0) ? selection : last;
  }, null);
}

function chooseDistributedCandidate(candidates, last) {
  const start = candidates.findIndex(candidate => candidate.id === last?.candidateId) + 1;
  const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
  const usable = rotated.filter(candidate => candidate.status.usable);
  const quota = candidate => candidate.status.accountSelection?.selection;
  const known = usable.filter(candidate => quota(candidate)?.quotaObserved === true);
  const winner = known.sort((a, b) => {
    const remaining = candidate => (quota(candidate).headroom ?? 0) - (candidate.plan.quotaCost5h ?? 0);
    return Number(quota(b).source === 'unlimited') - Number(quota(a).source === 'unlimited')
      || (quota(b).score ?? 0) - (quota(a).score ?? 0) || remaining(b) - remaining(a);
  })[0] ?? usable[0];
  return { winner, reason: known.length ? 'quota' : 'round_robin' };
}

function chooseRoleCandidate(candidates, last, role, sequential) {
  const { winner, reason } = sequential
    ? { winner: candidates.find(candidate => candidate.status.usable), reason: 'sequential' }
    : chooseDistributedCandidate(candidates, last);
  if (!winner) {
    const details = candidates.map(({ plan, status }) => `${plan.agent}: ${status.reason}`).join(', ');
    throw new Error(`No usable agent candidates for role '${role}' (${details}).`);
  }
  return {
    ...winner.plan, ...winner.status.accountSelection,
    roleSelection: {
      role, candidateId: winner.id, position: candidates.indexOf(winner), sequence: (last?.sequence ?? 0) + 1,
      agent: winner.plan.agent, account: winner.status.accountSelection?.account ?? winner.plan.account,
      reason
    }
  };
}

async function routeRoleCandidates({ plan, candidates, options, prepare, sequential }) {
  const { homeDir } = options;
  const key = createHash('sha256').update(plan.role).digest('hex');
  const lockPath = path.join(homeDir, 'cache', 'role-routing', `${key}.lock`);
  for (;;) {
    const last = lastRoleSelection(plan.role, homeDir);
    const probe = async candidate => ({ ...candidate, status: await checkAgentUsable({
      ...options, rotation: true, requireRemainingQuota: sequential, agentId: candidate.plan.agent, plan: candidate.plan
    }) });
    const statuses = sequential ? [] : await Promise.all(candidates.map(probe));
    if (sequential) {
      for (const candidate of candidates) {
        const checked = await probe(candidate);
        statuses.push(checked);
        if (checked.status.usable) break;
      }
    }
    if (!prepare) return chooseRoleCandidate(statuses, last, plan.role, sequential);
    const release = await acquirePidLock(lockPath, 30_000);
    if (!release) throw new Error(`Timed out assigning an agent for role '${plan.role}'.`);
    try {
      if (lastRoleSelection(plan.role, homeDir)?.sequence !== last?.sequence) continue;
      return await prepare(chooseRoleCandidate(statuses, last, plan.role, sequential));
    } finally {
      release();
    }
  }
}

function orderedCandidatePlans(config, overrides, plan) {
  const roleConfig = config.roles[plan.role];
  const candidates = roleConfig.candidates.map(candidate => ({
    id: candidate.id,
    plan: resolveExecutionPlan({ config, ...overrides, agent: candidate.agent, roleCandidate: candidate })
  }));
  candidates.splice(roleConfig.mainPosition ?? 0, 0, { id: 'main', plan });
  return candidates;
}

function isTaskAccountPinned(config, task) {
  if (task.accountPinned === true) return true;
  if (task.accountPinned === false) return false;
  const roleConfig = task.role != null ? config.roles?.[task.role] : null;
  if (!roleConfig) return false;
  if (task.roleSelection?.candidateId && task.roleSelection.candidateId !== 'main') {
    const candidate = roleConfig.candidates?.find(entry => entry.id === task.roleSelection.candidateId);
    return Boolean(candidate?.account);
  }
  return task.agent === roleConfig.agent && Boolean(roleConfig.account);
}

export async function resolveStartupReplacement({ config, registry, homeDir, task, tried, signal }) {
  const { taskId, runCount: runNumber, agent, role } = task;
  const reserve = options => {
    signal.throwIfAborted();
    return selectAccount({ ...options, dryRun: false, taskId, runNumber, reassigning: true,
      skipAccounts: tried.get(options.agentId), requireRemainingQuota: true });
  };
  const adapter = registry.get(agent);
  if (!isTaskAccountPinned(config, task) && adapter?.capabilities?.multiAccount) {
    const accounts = resolveEffectiveAccounts({ agentId: agent, adapter, config });
    if (hasAccountProfiles(config, agent, accounts)) {
      try {
        const { model, pool, exclude, excludeOrchestrator, quotaCost5h } = task;
        return await reserve({ agentId: agent, adapter, config, homeDir, accounts,
          model, pool, exclude, excludeOrchestrator, quotaCost5h });
      } catch (error) {
        if (!/^No available accounts\./.test(error.message)) throw error;
      }
    }
  }

  if (role == null || !config.roles?.[role]?.candidates?.length) return null;
  const overrides = { role, cwd: task.cwd,
    noProtocol: task.noProtocol, pool: task.pool, exclude: task.exclude,
    excludeOrchestrator: task.excludeOrchestrator };
  const candidates = orderedCandidatePlans(config, overrides, resolveExecutionPlan({ config, ...overrides }));
  for (const [position, { id, plan }] of candidates.entries()) {
    signal.throwIfAborted();
    if (id === 'main' || plan.agent === agent || tried.get(plan.agent)?.has(null)) continue;
    if (SANDBOX_MODES.indexOf(plan.sandbox) > SANDBOX_MODES.indexOf(task.sandbox)) plan.sandbox = task.sandbox;
    const status = await checkAgentUsable({ config, registry, homeDir, agentId: plan.agent, plan,
      rotation: true, requireRemainingQuota: true, selectAccountFn: reserve });
    if (!status.usable) continue;
    const replacement = { ...plan, ...status.accountSelection, role, noDelegation: task.noDelegation || plan.noDelegation };
    if (task.roleSelection) {
      replacement.roleSelection = { ...task.roleSelection, candidateId: id, position,
        agent: replacement.agent, account: replacement.account, reason: 'startup_timeout' };
    }
    return replacement;
  }
  return null;
}

/**
 * Resolve a plan and optionally persist its task under the role assignment lock.
 * Roles without explicit candidates retain their existing agent-override fallback.
 */
export async function resolveExecutionPlanAsync({
  config,
  registry,
  homeDir = resolveHomeDir(),
  checkAvailability,
  resolveAccounts,
  selectAccountFn,
  prepare,
  ...overrides
}) {
  const plan = resolveExecutionPlan({ config, ...overrides });
  const done = selected => prepare ? prepare(selected) : selected;
  const explicitAgent = typeof overrides.agent === 'string' && Boolean(overrides.agent.trim());
  if (plan.role === null || explicitAgent || !registry) {
    return done(plan);
  }

  const roleConfig = config.roles[plan.role];
  const roleCandidates = roleConfig.candidates ?? [];
  if (!roleCandidates.length) {
    return done(plan);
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
  const candidates = orderedCandidatePlans(config, overrides, plan);
  return routeRoleCandidates({ plan, candidates, options: probeOptions, prepare,
    sequential: roleConfig.routingMode === 'sequential' });
}
