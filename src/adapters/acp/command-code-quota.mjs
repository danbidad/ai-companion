import path from 'node:path';
import { WARNING_TYPES } from '../../contracts.mjs';
import { readJsonSafe } from '../../utils/fs.mjs';

const usageUrl = 'https://api.commandcode.ai/alpha/billing/credits';

export function parseCommandCodeQuota(payload, warn = () => {}) {
  const limits = payload?.windowLimits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('Command Code response is missing windowLimits.');
  }
  if (limits.fiveHour == null && limits.weekly == null && limits.limited !== false) {
    throw new Error('Command Code response is missing usage windows.');
  }
  const usage = { source: limits.limited === false ? 'unlimited' : 'server' };
  for (const field of ['fiveHour', 'weekly']) {
    usage[field + 'Remaining'] = null;
    usage[field + 'Reset'] = null;
    const window = limits[field];
    if (window == null) continue;
    const { used, cap, resetAt } = window;
    if (!Number.isFinite(used) || used < 0 || !Number.isFinite(cap) || cap < 0) {
      warn(`Command Code returned invalid used/cap values for ${field}.`);
      continue;
    }
    if (cap === 0) continue;
    usage[field + 'Remaining'] = Math.max(0, 100 - Math.round(used / cap * 100));
    const reset = typeof resetAt === 'number' ? new Date(resetAt) : new Date(Date.parse(resetAt));
    if (reset.getTime() > 0) usage[field + 'Reset'] = reset.toISOString();
  }
  if (usage.fiveHourRemaining !== null || usage.weeklyRemaining !== null) usage.source = 'server';
  return usage;
}

export function createCommandCodeQuotaProvider(fetchUsage = fetch) {
  return {
    async readAccountUsage({ alias, home, warnings = [] }) {
      const auth = home && (readJsonSafe(path.join(home, 'auth.json'))
        ?? readJsonSafe(path.join(home, '.commandcode', 'auth.json')));
      const apiKey = typeof auth?.apiKey === 'string' && auth.apiKey.trim();
      if (!apiKey) throw new Error('Command Code profile has no API key in auth.json.');
      let response;
      try {
        response = await fetchUsage(usageUrl, {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': 'ai-agent-server' },
          signal: AbortSignal.timeout(15_000), redirect: 'error'
        });
      } catch {
        throw new Error('Command Code usage API request failed.');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Command Code usage API returned HTTP ${response.status}.`);
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error('Command Code usage API returned invalid JSON.');
      }
      const usage = parseCommandCodeQuota(payload, reason => warnings.push({
        type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'server', account: alias, reason
      }));
      const identity = [auth.userName, auth.email].find(value => typeof value === 'string' && value.trim())?.trim();
      return { ...usage, ...(identity ? { identity } : {}) };
    }
  };
}
