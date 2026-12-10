import os from 'node:os';
import path from 'node:path';
import { spawnAgentProcess } from '../common.mjs';

const windows = new Map([['5h', 'fiveHour'], ['weekly', 'weekly']]);

export function parseAgyQuota(payload) {
  const data = payload?.command?.data;
  if (payload?.status !== 'SUCCESS' || !Array.isArray(data?.groups)) {
    throw new Error('Antigravity CLI did not return quota groups.');
  }
  const groups = [];
  for (const group of data.groups) {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
    const usage = { name: group.name };
    for (const bucket of group.buckets) {
      const window = windows.get(bucket?.window);
      const fraction = bucket?.remaining_fraction;
      if (!window || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const reset = Date.parse(bucket.reset_time);
      usage[window + 'Remaining'] = Number((fraction * 100).toFixed(2));
      usage[window + 'Reset'] = reset > 0 ? new Date(reset).toISOString() : null;
    }
    if (usage.fiveHourRemaining !== undefined || usage.weeklyRemaining !== undefined) groups.push(usage);
  }
  if (!groups.length) throw new Error('Antigravity CLI returned no usage windows.');
  const summary = { source: 'cli', groups };
  for (const window of ['fiveHour', 'weekly']) {
    const remaining = window + 'Remaining';
    const reset = window + 'Reset';
    const lowest = groups.reduce((best, group) =>
      group[remaining] < (best?.[remaining] ?? Infinity) ? group : best, null);
    summary[remaining] = lowest?.[remaining] ?? null;
    summary[reset] = lowest?.[reset] ?? null;
  }
  return summary;
}

function accountEnv(home) {
  const defaultHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  if (!home || !path.relative(defaultHome, home)) return process.env;
  const profile = path.resolve(home);
  const root = path.basename(profile) === 'antigravity-cli' && path.basename(path.dirname(profile)) === '.gemini'
    ? path.dirname(path.dirname(profile)) : profile;
  const env = {
    ...process.env, HOME: root,
    ...(process.platform === 'win32' && { USERPROFILE: root }),
    XDG_CONFIG_HOME: path.join(root, '.config'),
    XDG_DATA_HOME: path.join(root, '.local', 'share'),
    XDG_CACHE_HOME: path.join(root, '.cache')
  };
  delete env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  delete env.AGY_ADC_AUTH;
  return env;
}

export function createAgyQuotaProvider(command, prefix, spawn = spawnAgentProcess) {
  return {
    async readAccountUsage({ home }) {
      const signal = AbortSignal.timeout(15_000);
      const child = spawn(command, [...prefix, 'usage', '--json'], {
        env: accountEnv(home), signal, stdio: ['ignore', 'pipe', 'ignore']
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (signal.aborted) throw new Error('Antigravity CLI quota lookup timed out.');
      if (code !== 0) throw new Error(`Antigravity CLI quota lookup failed (exit ${code}).`);
      let payload;
      try {
        payload = JSON.parse(output);
      } catch {
        throw new Error('Antigravity CLI quota output is not valid JSON.');
      }
      return parseAgyQuota(payload);
    }
  };
}
