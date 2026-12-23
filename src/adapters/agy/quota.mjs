import { stripVTControlCharacters } from 'node:util';
import { spawnAgentProcess } from '../common.mjs';
import { agyOriginalHome, fileAccountHome, ORIGINAL_HOME_ENV } from './home.mjs';

const windows = new Map([['5h', 'fiveHour'], ['weekly', 'weekly']]);
const quotaGroupNames = { claude: /\bclaude\b/i, gemini: /\bgemini\b/i };

export function agyModelQuotaGroup(model) {
  if (!model) return null;
  return /^(?:claude[-\s]+)?(?:opus|sonnet)\b/i.test(model) ? 'claude' : 'gemini';
}

export function agyQuotaForGroup(usage, quotaGroup) {
  const group = usage.groups?.find(({ name }) => quotaGroupNames[quotaGroup].test(name));
  return {
    ...usage,
    source: group ? usage.source : 'unknown',
    fiveHourRemaining: group?.fiveHourRemaining ?? null,
    fiveHourReset: group?.fiveHourReset ?? null,
    weeklyRemaining: group?.weeklyRemaining ?? null,
    weeklyReset: group?.weeklyReset ?? null
  };
}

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

export const AGY_AUTH_MODES = Object.freeze(['unified', 'isolated', 'file']);
export const DEFAULT_AGY_AUTH_MODE = 'unified';

const AUTH_SETTINGS = {
  unified: { env: {}, unset: [] },
  isolated: {
    env: { AGY_UNIFIED_LOGIN: 'false' },
    unset: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH']
  },
  file: {
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' },
    unset: ['AGY_UNIFIED_LOGIN', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH']
  }
};
const HOME_ENV = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';

export function isValidAgyAuthMode(mode) {
  return AGY_AUTH_MODES.includes(mode);
}

export function normalizeAgyAuthMode(accountOrMode) {
  if (fileAccountHome(accountOrMode)) return 'file';
  const mode = typeof accountOrMode === 'string' ? accountOrMode : accountOrMode?.authMode;
  if (mode === undefined) return DEFAULT_AGY_AUTH_MODE;
  return isValidAgyAuthMode(mode) ? mode : null;
}

export function detectCurrentAgyAuthMode(env = process.env) {
  const read = key => {
    const actualKey = process.platform === 'win32'
      ? Object.keys(env).find(name => name.toUpperCase() === key) ?? key
      : key;
    return env[actualKey]?.toLowerCase();
  };
  if (read('AGY_UNIFIED_LOGIN') === 'false') return 'isolated';
  if (read('AGY_CLI_FORCE_FILE_TOKEN_STORAGE') === 'true') return 'file';
  return DEFAULT_AGY_AUTH_MODE;
}

export function resolveAgyAccountEnv(account = {}) {
  const home = fileAccountHome(account);
  const restore = !home && normalizeAgyAuthMode(account) === DEFAULT_AGY_AUTH_MODE && process.env[ORIGINAL_HOME_ENV];
  return {
    ...AUTH_SETTINGS[normalizeAgyAuthMode(account) ?? DEFAULT_AGY_AUTH_MODE].env,
    ...(home && { [HOME_ENV]: home, [ORIGINAL_HOME_ENV]: agyOriginalHome() }),
    ...(restore && { [HOME_ENV]: restore })
  };
}

export function resolveAgyAccountUnset(account = {}) {
  const mode = normalizeAgyAuthMode(account) ?? DEFAULT_AGY_AUTH_MODE;
  if (mode === DEFAULT_AGY_AUTH_MODE && process.env[ORIGINAL_HOME_ENV]) {
    return ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', ORIGINAL_HOME_ENV];
  }
  return [...AUTH_SETTINGS[mode].unset];
}

export function buildAgyExecutionEnv(baseEnv, overrides = {}, { account, authMode } = {}) {
  const env = { ...baseEnv };
  const windows = process.platform === 'win32';
  const removeKey = target => {
    if (!windows) {
      delete env[target];
      return;
    }
    const upper = target.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === upper) delete env[existing];
    }
  };
  const profile = authMode ? { ...account, authMode } : account;
  const homeEnv = fileAccountHome(profile) || (baseEnv[ORIGINAL_HOME_ENV] && normalizeAgyAuthMode(profile) === DEFAULT_AGY_AUTH_MODE)
    ? resolveAgyAccountEnv(profile) : {};
  for (const key of resolveAgyAccountUnset(profile)) removeKey(key);
  for (const [key, value] of Object.entries({ ...overrides, ...homeEnv })) {
    removeKey(key);
    if (value !== undefined && value !== null) env[key] = value;
  }
  return env;
}

export function parseAgyLoginStatus(output) {
  if (typeof output !== 'string') return null;
  const line = stripVTControlCharacters(output).match(/^[^\S\r\n]*Signed in as[^\S\r\n]+([^\r\n]+)/mi);
  return line?.[1].trim().replace(/(?:^|\s+)\([^)]*\)\.?$|\.$/, '').trim() || null;
}

export function createAgyQuotaProvider(command, prefix, spawn = spawnAgentProcess) {
  async function run(args, env, label) {
    const signal = AbortSignal.timeout(15_000);
    const child = spawn(command, [...prefix, ...args], {
      env, signal, stdio: ['ignore', 'pipe', 'ignore']
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (signal.aborted) throw new Error(`Antigravity CLI ${label} timed out.`);
    if (code !== 0) throw new Error(`Antigravity CLI ${label} failed (exit ${code}).`);
    return output;
  }

  return {
    async readAccountUsage({ account }) {
      const env = buildAgyExecutionEnv(process.env, resolveAgyAccountEnv(account), { account });
      const [output, identity] = await Promise.all([
        run(['usage', '--json'], env, 'quota lookup'),
        run(['login', '--status'], env, 'login status').then(parseAgyLoginStatus).catch(() => null)
      ]);
      let payload;
      try {
        payload = JSON.parse(output);
      } catch {
        throw new Error('Antigravity CLI quota output is not valid JSON.');
      }
      return { ...parseAgyQuota(payload), ...(identity ? { identity } : {}) };
    }
  };
}
