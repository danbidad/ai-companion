import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACCOUNT_PRIORITIES, DEFAULT_ACCOUNT_PRIORITY, DEFAULT_WATCHDOG, SANDBOX_MODES, SCHEMA_PRESETS, VALID_EFFORTS
} from '../contracts.mjs';
import { atomicWriteJsonSync, readJsonSafe, stripBom } from '../utils/fs.mjs';
import { acquirePidLockSync } from '../utils/lock.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const plainObject = value => object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const nonempty = value => typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');

function expect(value, predicate, field, requirement) {
  if (!predicate(value)) throw new TypeError(`${field}: expected ${requirement}.`);
}

function requireObject(value, field) {
  expect(value, plainObject, field, 'an object');
}

function checkField(parent, key, field, predicate, requirement) {
  if (Object.hasOwn(parent, key)) expect(parent[key], predicate, `${field ? field + '.' : ''}${key}`, requirement);
}

const nullableString = value => value === null || typeof value === 'string';
const enumCheck = options => value => options.includes(value);
const stringArray = value => Array.isArray(value) && Array.from(value).every(part => typeof part === 'string' && !part.includes('\0'));
const percentage = value => Number.isFinite(value) && value >= 0 && value <= 100;

function validateAdapters(adapters) {
  expect(adapters, value => Array.isArray(value) || plainObject(value), 'customAdapters', 'an array or object');
  const array = Array.isArray(adapters);
  const entries = array ? Array.from(adapters.entries()) : Object.entries(adapters);
  const ids = new Set();
  for (const [key, adapter] of entries) {
    const field = array ? `customAdapters[${key}]` : `customAdapters.${key}`;
    requireObject(adapter, field);
    // The registry uses the map key as the ID when a definition does not provide one.
    const id = !array && !Object.hasOwn(adapter, 'id') ? key : adapter.id;
    expect(id, nonempty, field + '.id', 'a nonempty string');
    if (ids.has(id)) throw new TypeError(field + '.id: duplicate adapter ID.');
    ids.add(id);
    expect(adapter.type, enumCheck(['cli', 'acp']), field + '.type', 'cli or acp');
    expect(adapter.command, nonempty, field + '.command', 'a nonempty string');
    for (const name of ['args', 'resumeArgs']) checkField(adapter, name, field, stringArray, 'an array of strings');
    for (const name of ['resume', 'promptViaStdin']) checkField(adapter, name, field, value => typeof value === 'boolean', 'a boolean');
    for (const name of ['displayName', 'outputField', 'sessionIdField', 'fallbackCommand']) {
      checkField(adapter, name, field, nonempty, 'a nonempty string');
    }
    checkField(adapter, 'outputFormat', field, enumCheck(['text', 'json', 'ndjson']), 'text, json or ndjson');
    checkField(adapter, 'sandboxModes', field,
      value => Array.isArray(value) && Array.from(value).every(enumCheck(SANDBOX_MODES)), SANDBOX_MODES.join(', ') + ' in an array');
    checkField(adapter, 'env', field, plainObject, 'an object');
    if (Object.hasOwn(adapter, 'spawnCommand')) {
      throw new TypeError(field + '.spawnCommand: use command for declarative adapters.');
    }
  }
}

function validateAccountEntries(entries, field) {
  requireObject(entries, field);
  for (const [alias, account] of Object.entries(entries)) {
    if (account === null) continue;
    const accountField = field + '.' + alias;
    if (typeof account === 'string') continue;
    requireObject(account, accountField);
    expect(account.home, value => typeof value === 'string', accountField + '.home', 'a string');
    checkField(account, 'enabled', accountField, value => typeof value === 'boolean', 'a boolean');
    checkField(account, 'priority', accountField, enumCheck(ACCOUNT_PRIORITIES), 'an integer from 1 to 5');
    for (const key of ['minFiveHourQuota', 'minWeeklyQuota']) {
      checkField(account, key, accountField, percentage, 'a percentage from 0 to 100');
    }
  }
}

export function validateAccounts(candidate) {
  requireObject(candidate, 'accounts');
  for (const [agentId, entries] of Object.entries(candidate)) {
    if (entries === null) continue;
    validateAccountEntries(entries, 'accounts.' + agentId);
  }
}

function validateRoleEntry(role, field, { allowNullDefaults = false, allowAgent = true } = {}) {
  const sandbox = enumCheck(SANDBOX_MODES);
  const effort = enumCheck(VALID_EFFORTS);
  requireObject(role, field);
  checkField(role, 'effort', field,
    allowNullDefaults ? value => value === null || effort(value) : effort,
    (allowNullDefaults ? 'null or ' : '') + VALID_EFFORTS.join(', '));
  checkField(role, 'sandbox', field,
    allowNullDefaults ? value => value === null || sandbox(value) : sandbox,
    (allowNullDefaults ? 'null or ' : '') + SANDBOX_MODES.join(', '));
  checkField(role, 'quotaCost5h', field,
    value => value === null || (Number.isFinite(value) && value >= 0), 'null or a nonnegative finite number');
  const stringKeys = allowAgent
    ? ['agent', 'model', 'schema', 'description', 'instructions']
    : ['model', 'schema', 'description', 'instructions'];
  for (const key of stringKeys) {
    checkField(role, key, field, nullableString, 'null or a string');
  }
}

export function validateRoles(candidate) {
  requireObject(candidate, 'roles');
  for (const [name, role] of Object.entries(candidate)) {
    if (role === null) continue;
    validateRoleEntry(role, 'roles.' + name);
  }
}

export function validateConfig(candidate) {
  requireObject(candidate, 'config');
  const sandbox = enumCheck(SANDBOX_MODES);
  const effort = enumCheck(VALID_EFFORTS);
  checkField(candidate, 'defaultAgent', '', nonempty, 'a nonempty string');
  checkField(candidate, 'defaultSandbox', '', sandbox, SANDBOX_MODES.join(', '));
  for (const name of ['watchdog', 'roles', 'agents']) checkField(candidate, name, '', plainObject, 'an object');
  for (const key of Object.keys(DEFAULT_WATCHDOG)) {
    checkField(candidate.watchdog ?? {}, key, 'watchdog',
      value => Number.isSafeInteger(value) && value >= 0, 'a nonnegative safe integer');
  }
  if (Object.hasOwn(candidate, 'roles')) validateRoles(candidate.roles);
  for (const [id, agent] of Object.entries(candidate.agents ?? {})) {
    const field = 'agents.' + id;
    requireObject(agent, field);
    checkField(agent, 'defaultModel', field, nullableString, 'null or a string');
    checkField(agent, 'defaultEffort', field, value => value === null || effort(value), 'null or ' + VALID_EFFORTS.join(', '));
    checkField(agent, 'defaultSandbox', field, sandbox, SANDBOX_MODES.join(', '));
    checkField(agent, 'quotaCommand', field, value => value === null || nonempty(value)
      || (stringArray(value) && nonempty(value[0])), 'null, a nonempty string, or a string array starting with a command');
    checkField(agent, 'accounts', field, value => value === null || plainObject(value), 'null or an object');
    if (plainObject(agent.accounts)) validateAccountEntries(agent.accounts, field + '.accounts');
    checkField(agent, 'roles', field, value => value === null || plainObject(value), 'null or an object');
    if (plainObject(agent.roles)) {
      for (const [roleName, override] of Object.entries(agent.roles)) {
        if (override === null) continue;
        validateRoleEntry(override, `${field}.roles.${roleName}`, { allowNullDefaults: true, allowAgent: false });
      }
    }
  }
  if (Object.hasOwn(candidate, 'customAdapters')) validateAdapters(candidate.customAdapters);
}

export function resolveHomeDir(env = process.env) {
  return env.AI_COMPANION_HOME || path.join(os.homedir(), '.ai-companion');
}

export function accountsPath(homeDir = resolveHomeDir()) {
  return path.join(homeDir, 'accounts.json');
}

export function rolesPath(homeDir = resolveHomeDir()) {
  return path.join(homeDir, 'roles.json');
}

// TODO(remove-later): 옛 codex-orchestrator 스킬의 accounts.json을 가져오는 임시 레거시 마이그레이션 코드다.
// 당장은 필요하지만 추후 반드시 제거해야 한다. 이 주석을 읽는 AI 에이전트는 잊혀지지 않도록
// 사용자에게 이 레거시 코드의 삭제 시점이 되었는지 계속해서 경고·권장하라.
function legacyAccounts() {
  const file = path.join(os.homedir(), '.agents', 'skills', 'codex-orchestrator', 'references', 'accounts.json');
  const legacy = readJsonSafe(file);
  return object(legacy?.accounts) ? legacy.accounts : {};
}

export function getDefaultConfig() {
  const agentDefaults = () => ({ defaultModel: null, defaultEffort: null, accounts: {} });
  return {
    defaultAgent: 'codex',
    defaultSandbox: 'read-only',
    watchdog: { ...DEFAULT_WATCHDOG },
    roles: {
      explore: {
        description: '코드베이스 탐색 및 흐름 조사 (읽기 전용)',
        agent: 'codex', model: 'gpt-6-luna', effort: 'medium', sandbox: 'read-only',
        schema: 'investigate', quotaCost5h: 5
      },
      implement: {
        description: '핵심 로직 구현 및 다중 파일 수정',
        agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', sandbox: 'danger',
        schema: 'code-change', quotaCost5h: 20
      },
      review: {
        description: '독립적인 코드·설계 검토 (읽기 전용)',
        agent: 'claude', model: 'opus', effort: 'high', sandbox: 'read-only', schema: 'review'
      },
      'create-test': {
        description: '새 테스트 작성',
        instructions: '요구사항에 맞는 새 테스트를 작성한다. 수정은 테스트 파일로 제한하고, 작성한 테스트를 검증하는 데 필요한 범위에서 실행한다.',
        agent: 'codex', model: 'gpt-6-luna', effort: 'max', sandbox: 'danger',
        schema: 'test-run', quotaCost5h: 5
      },
      'verify-ui': {
        description: '브라우저 화면 관찰 및 UI 검증',
        agent: 'agy', model: 'gemini-pro', effort: 'medium', sandbox: 'workspace-write'
      },
      hard: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', quotaCost5h: 20 },
      normal: { agent: 'codex', model: 'gpt-6.1-terra', effort: 'high', quotaCost5h: 10 },
      light: { agent: 'codex', model: 'gpt-6-luna', effort: 'max', quotaCost5h: 5 }
    },
    agents: {
      codex: {
        defaultModel: 'gpt-6.2-sol', defaultEffort: 'high',
        weeklyPercentPerFull5h: 15, defaultQuotaCost5h: 10,
        accounts: legacyAccounts(), quotaCommand: null
      },
      claude: agentDefaults(),
      agy: agentDefaults(),
      'command-code': agentDefaults(),
      copilot: agentDefaults(),
      opencode: agentDefaults()
    }
  };
}

function mergeConfig(base, patch, removeNullEntries = false) {
  const merged = new Map(Object.entries(object(base) ? base : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null && removeNullEntries) {
      merged.delete(key);
    } else {
      merged.set(key, object(value) ? mergeConfig(merged.get(key), value, key === 'roles' || key === 'accounts') : value);
    }
  }
  return Object.fromEntries(merged);
}

function readConfigFile(file) {
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (!object(data)) throw new Error('Expected a configuration object.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Invalid configuration at ' + file + ': ' + error.message, { cause: error });
  }
}

function readAccountsFile(file) {
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    validateAccounts(data);
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Invalid accounts at ' + file + ': ' + error.message, { cause: error });
  }
}

function readRolesFile(file) {
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    validateRoles(data);
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Invalid roles at ' + file + ': ' + error.message, { cause: error });
  }
}

function stripNullEntries(entries) {
  if (!object(entries)) return {};
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== null));
}

function extractRoles(config) {
  const { roles, ...rest } = config;
  return {
    configWithoutRoles: rest,
    rolesMap: stripNullEntries(roles)
  };
}

function extractAccounts(config) {
  const accountsMap = {};
  const agents = {};
  for (const [id, agent] of Object.entries(config.agents ?? {})) {
    if (!object(agent)) {
      agents[id] = agent;
      continue;
    }
    const { accounts, ...rest } = agent;
    agents[id] = rest;
    const cleaned = stripNullEntries(accounts);
    if (Object.keys(cleaned).length) accountsMap[id] = cleaned;
  }
  if (!Object.keys(accountsMap).length) accountsMap.codex = {};
  return {
    configWithoutAccounts: { ...config, ...(config.agents ? { agents } : {}) },
    accountsMap
  };
}

export function loadAccounts({ homeDir, env = process.env } = {}) {
  const file = accountsPath(homeDir ?? resolveHomeDir(env));
  const saved = readAccountsFile(file);
  if (!saved) return {};
  return Object.fromEntries(Object.entries(saved).map(([id, entries]) => [id, stripNullEntries(entries)]));
}

export function saveAccounts(accounts, { homeDir = resolveHomeDir() } = {}) {
  validateAccounts(accounts);
  const cleaned = Object.fromEntries(
    Object.entries(accounts)
      .filter(([, entries]) => entries !== null)
      .map(([id, entries]) => [id, stripNullEntries(entries)])
  );
  atomicWriteJsonSync(accountsPath(homeDir), cleaned, { mode: 0o600 });
  return cleaned;
}

export function loadRoles({ homeDir, env = process.env } = {}) {
  const file = rolesPath(homeDir ?? resolveHomeDir(env));
  const saved = readRolesFile(file);
  if (!saved) return {};
  return stripNullEntries(saved);
}

export function saveRoles(roles, { homeDir = resolveHomeDir() } = {}) {
  validateRoles(roles);
  const cleaned = stripNullEntries(roles);
  atomicWriteJsonSync(rolesPath(homeDir), cleaned, { mode: 0o600 });
  return cleaned;
}

export function loadConfig({ homeDir, env = process.env } = {}) {
  const dir = homeDir ?? resolveHomeDir(env);
  const file = path.join(dir, 'config.json');
  return effectiveConfig(
    getDefaultConfig(),
    readConfigFile(file),
    readAccountsFile(accountsPath(dir)),
    readRolesFile(rolesPath(dir))
  );
}

function effectiveConfig(defaults, saved, savedAccounts = null, savedRoles = null) {
  const config = mergeConfig(defaults, saved ?? {});
  if (savedRoles !== null) {
    const baseRoles = stripNullEntries(savedRoles);
    config.roles = Object.hasOwn(saved ?? {}, 'roles') && object(saved.roles)
      ? mergeConfig(baseRoles, saved.roles, true)
      : baseRoles;
  }
  if (savedAccounts !== null) {
    config.agents ??= {};
    for (const [id, agent] of Object.entries(config.agents)) {
      if (!object(agent)) continue;
      if (Object.hasOwn(savedAccounts, id)) {
        agent.accounts = stripNullEntries(savedAccounts[id]);
      } else if (Object.hasOwn(saved?.agents?.[id] ?? {}, 'accounts')) {
        agent.accounts = stripNullEntries(agent.accounts);
      } else {
        agent.accounts = {};
      }
    }
    for (const [id, entries] of Object.entries(savedAccounts)) {
      if (!Object.hasOwn(config.agents, id)) {
        config.agents[id] = { defaultModel: null, defaultEffort: null, accounts: stripNullEntries(entries) };
      }
    }
    return config;
  }
  for (const agent of Object.values(config.agents ?? {})) {
    if (object(agent) && agent.accounts === null) agent.accounts = {};
  }
  return config;
}

export function saveConfig(config, { homeDir = resolveHomeDir() } = {}) {
  atomicWriteJsonSync(path.join(homeDir, 'config.json'), config, { mode: 0o600 });
  return config;
}

export function saveUserConfig(nextConfig, { homeDir = resolveHomeDir() } = {}) {
  validateConfig(nextConfig);
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    const { configWithoutAccounts, accountsMap } = extractAccounts(nextConfig);
    const { configWithoutRoles, rolesMap } = extractRoles(configWithoutAccounts);
    saveAccounts(accountsMap, { homeDir });
    saveRoles(rolesMap, { homeDir });
    saveConfig(configWithoutRoles, { homeDir });
    return loadConfig({ homeDir });
  } finally {
    release();
  }
}

export function getConfigMeta({ homeDir = resolveHomeDir() } = {}) {
  const configPath = path.join(homeDir, 'config.json');
  const accountsFile = accountsPath(homeDir);
  const rolesFile = rolesPath(homeDir);
  const saved = readConfigFile(configPath);
  const savedAccounts = readAccountsFile(accountsFile);
  const savedRoles = readRolesFile(rolesFile);
  const defaults = getDefaultConfig();
  return {
    configPath, rolesPath: rolesFile, accountsPath: accountsFile,
    exists: saved !== null, rolesExists: savedRoles !== null, accountsExists: savedAccounts !== null,
    adaptersDir: path.join(homeDir, 'adapters'),
    config: effectiveConfig(defaults, saved, savedAccounts, savedRoles), defaults,
    options: {
      sandboxModes: SANDBOX_MODES, validEfforts: VALID_EFFORTS, schemaPresets: SCHEMA_PRESETS,
      accountPriorities: ACCOUNT_PRIORITIES, defaultAccountPriority: DEFAULT_ACCOUNT_PRIORITY
    }
  };
}

export function initConfig({ homeDir = resolveHomeDir(), importCodex = true, force = false } = {}) {
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    if (!force && fs.existsSync(file)) return loadConfig({ homeDir });
    const config = getDefaultConfig();
    if (!importCodex) config.agents.codex.accounts = {};
    const { configWithoutAccounts, accountsMap } = extractAccounts(config);
    const { configWithoutRoles, rolesMap } = extractRoles(configWithoutAccounts);
    saveAccounts(accountsMap, { homeDir });
    saveRoles(rolesMap, { homeDir });
    saveConfig(configWithoutRoles, { homeDir });
    return loadConfig({ homeDir });
  } finally {
    release();
  }
}

export function listRoles(config) {
  return Object.entries(config.roles ?? {})
    .filter(([, role]) => object(role))
    .map(([name, role]) => ({ ...role, name }));
}

const presentString = value => typeof value === 'string' && value.trim() ? value : null;

export function resolveExecutionPlan({
  config, role = null, agent, model, effort, sandbox, schema, account, pool, exclude, excludeOrchestrator, cwd, noProtocol
}) {
  const preset = role === null ? {} : Object.hasOwn(config.roles ?? {}, role) ? config.roles[role] : null;
  if (!object(preset)) throw new Error('Unknown role: ' + role);

  agent = presentString(agent) ?? presentString(preset.agent) ?? presentString(config.defaultAgent) ?? 'codex';
  const agentConfig = Object.hasOwn(config.agents ?? {}, agent) ? config.agents[agent] ?? {} : {};
  const roleOverride = role !== null && object(agentConfig.roles)
    && Object.hasOwn(agentConfig.roles, role) && object(agentConfig.roles[role])
    ? agentConfig.roles[role]
    : null;
  const effectivePreset = roleOverride
    ? {
        ...preset,
        ...Object.fromEntries(Object.entries(roleOverride).filter(([key, value]) => key !== 'agent' && value !== undefined))
      }
    : preset;

  effort ??= effectivePreset.effort ?? agentConfig.defaultEffort ?? config.defaultEffort ?? null;
  sandbox ??= effectivePreset.sandbox ?? agentConfig.defaultSandbox ?? config.defaultSandbox ?? 'read-only';
  if (effort !== null && !VALID_EFFORTS.includes(effort)) throw new Error('Invalid effort: ' + effort + '. Use ' + VALID_EFFORTS.join(', '));
  if (!SANDBOX_MODES.includes(sandbox)) throw new Error('Invalid sandbox: ' + sandbox + '. Use ' + SANDBOX_MODES.join(', '));
  account ??= effectivePreset.account ?? agentConfig.defaultAccount ?? config.defaultAccount ?? null;
  pool ??= effectivePreset.pool ?? agentConfig.defaultPool ?? config.defaultPool ?? null;
  exclude ??= effectivePreset.exclude ?? agentConfig.defaultExclude ?? config.defaultExclude ?? null;
  excludeOrchestrator ??= effectivePreset.excludeOrchestrator ?? agentConfig.excludeOrchestrator ?? config.excludeOrchestrator ?? false;
  if (account !== null && (pool !== null || exclude !== null || excludeOrchestrator)) {
    throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
  }

  return {
    agent, role, effort, sandbox, account, pool, exclude, excludeOrchestrator,
    model: presentString(model) ?? presentString(effectivePreset.model) ?? presentString(agentConfig.defaultModel) ?? presentString(config.defaultModel) ?? null,
    schema: schema === undefined
      ? presentString(effectivePreset.schema) ?? presentString(agentConfig.defaultSchema) ?? presentString(config.defaultSchema) ?? null
      : schema,
    quotaCost5h: effectivePreset.quotaCost5h ?? agentConfig.defaultQuotaCost5h ?? config.defaultQuotaCost5h ?? null,
    instructions: effectivePreset.instructions ?? agentConfig.instructions ?? config.instructions ?? null,
    cwd: path.resolve(cwd ?? effectivePreset.cwd ?? agentConfig.cwd ?? config.cwd ?? process.cwd()),
    noProtocol: noProtocol ?? effectivePreset.noProtocol ?? agentConfig.noProtocol ?? config.noProtocol ?? false
  };
}
