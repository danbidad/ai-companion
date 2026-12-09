import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_WATCHDOG, SANDBOX_MODES, SCHEMA_PRESETS, VALID_EFFORTS } from '../contracts.mjs';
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
  for (const [name, role] of Object.entries(candidate.roles ?? {})) {
    if (role === null) continue;
    const field = 'roles.' + name;
    requireObject(role, field);
    checkField(role, 'effort', field, effort, VALID_EFFORTS.join(', '));
    checkField(role, 'sandbox', field, sandbox, SANDBOX_MODES.join(', '));
    checkField(role, 'quotaCost5h', field,
      value => value === null || (Number.isFinite(value) && value >= 0), 'null or a nonnegative finite number');
    for (const key of ['agent', 'model', 'schema', 'description', 'instructions']) {
      checkField(role, key, field, nullableString, 'null or a string');
    }
  }
  for (const [id, agent] of Object.entries(candidate.agents ?? {})) {
    const field = 'agents.' + id;
    requireObject(agent, field);
    checkField(agent, 'defaultModel', field, nullableString, 'null or a string');
    checkField(agent, 'defaultEffort', field, value => value === null || effort(value), 'null or ' + VALID_EFFORTS.join(', '));
    checkField(agent, 'defaultSandbox', field, sandbox, SANDBOX_MODES.join(', '));
    checkField(agent, 'quotaCommand', field, value => value === null || nonempty(value)
      || (stringArray(value) && nonempty(value[0])), 'null, a nonempty string, or a string array starting with a command');
    checkField(agent, 'accounts', field, value => value === null || plainObject(value), 'null or an object');
    for (const [alias, account] of Object.entries(agent.accounts ?? {})) {
      const accountField = field + '.accounts.' + alias;
      if (typeof account === 'string') continue;
      requireObject(account, accountField);
      expect(account.home, value => typeof value === 'string', accountField + '.home', 'a string');
    }
  }
  if (Object.hasOwn(candidate, 'customAdapters')) validateAdapters(candidate.customAdapters);
}

export function resolveHomeDir(env = process.env) {
  return env.AI_COMPANION_HOME || path.join(os.homedir(), '.ai-companion');
}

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
      test: {
        description: '테스트 작성 및 실행',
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

export function loadConfig({ homeDir, env = process.env } = {}) {
  const file = path.join(homeDir ?? resolveHomeDir(env), 'config.json');
  return effectiveConfig(getDefaultConfig(), readConfigFile(file));
}

function effectiveConfig(defaults, saved) {
  const config = mergeConfig(defaults, saved ?? {});
  for (const agent of Object.values(config.agents ?? {})) {
    if (object(agent) && agent.accounts === null) agent.accounts = {};
  }
  return config;
}

export function saveConfig(config, { homeDir = resolveHomeDir() } = {}) {
  atomicWriteJsonSync(path.join(homeDir, 'config.json'), config, { mode: 0o600 });
  return config;
}

function preserveDeletions(defaults, entries = {}) {
  const deletions = Object.keys(defaults).filter(key => !Object.hasOwn(entries, key));
  return { ...Object.fromEntries(deletions.map(key => [key, null])), ...entries };
}

export function saveUserConfig(nextConfig, { homeDir = resolveHomeDir() } = {}) {
  validateConfig(nextConfig);
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    const defaults = getDefaultConfig();
    const agents = new Map(Object.entries(nextConfig.agents ?? {}));
    for (const [id, agentDefault] of Object.entries(defaults.agents)) {
      const agent = agents.get(id) ?? {};
      if (agent.accounts === null || !Object.keys(agentDefault.accounts).length) continue;
      agents.set(id, { ...agent, accounts: preserveDeletions(agentDefault.accounts, agent.accounts) });
    }
    saveConfig({
      ...nextConfig,
      roles: preserveDeletions(defaults.roles, nextConfig.roles),
      agents: Object.fromEntries(agents)
    }, { homeDir });
    return loadConfig({ homeDir });
  } finally {
    release();
  }
}

export function getConfigMeta({ homeDir = resolveHomeDir() } = {}) {
  const configPath = path.join(homeDir, 'config.json');
  const saved = readConfigFile(configPath);
  const defaults = getDefaultConfig();
  return {
    configPath, exists: saved !== null, adaptersDir: path.join(homeDir, 'adapters'),
    config: effectiveConfig(defaults, saved), defaults,
    options: { sandboxModes: SANDBOX_MODES, validEfforts: VALID_EFFORTS, schemaPresets: SCHEMA_PRESETS }
  };
}

export function initConfig({ homeDir = resolveHomeDir(), importCodex = true, force = false } = {}) {
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    if (!force && fs.existsSync(file)) return loadConfig({ homeDir });
    const config = getDefaultConfig();
    if (!importCodex) {
      // Preserve the empty account list on reload, even when legacy defaults exist.
      const patch = {
        ...config,
        agents: { ...config.agents, codex: { ...config.agents.codex, accounts: null } }
      };
      saveConfig(patch, { homeDir });
      config.agents.codex.accounts = {};
      return config;
    }
    return saveConfig(config, { homeDir });
  } finally {
    release();
  }
}

export function listRoles(config) {
  return Object.entries(config.roles ?? {})
    .filter(([, role]) => object(role))
    .map(([name, role]) => ({ ...role, name }));
}

export function resolveExecutionPlan({
  config, role = null, agent, model, effort, sandbox, schema, account, pool, excludeOrchestrator, cwd, noProtocol
}) {
  const preset = role === null ? {} : Object.hasOwn(config.roles ?? {}, role) ? config.roles[role] : null;
  if (!object(preset)) throw new Error('Unknown role: ' + role);

  agent ??= preset.agent ?? config.defaultAgent ?? 'codex';
  const agentConfig = Object.hasOwn(config.agents ?? {}, agent) ? config.agents[agent] ?? {} : {};
  effort ??= preset.effort ?? agentConfig.defaultEffort ?? config.defaultEffort ?? null;
  sandbox ??= preset.sandbox ?? agentConfig.defaultSandbox ?? config.defaultSandbox ?? 'read-only';
  if (effort !== null && !VALID_EFFORTS.includes(effort)) throw new Error('Invalid effort: ' + effort + '. Use ' + VALID_EFFORTS.join(', '));
  if (!SANDBOX_MODES.includes(sandbox)) throw new Error('Invalid sandbox: ' + sandbox + '. Use ' + SANDBOX_MODES.join(', '));
  account ??= preset.account ?? agentConfig.defaultAccount ?? config.defaultAccount ?? null;
  pool ??= preset.pool ?? agentConfig.defaultPool ?? config.defaultPool ?? null;
  excludeOrchestrator ??= preset.excludeOrchestrator ?? agentConfig.excludeOrchestrator ?? config.excludeOrchestrator ?? false;
  if (account !== null && (pool !== null || excludeOrchestrator)) {
    throw new Error('--account cannot be combined with --pool or --excludeOrchestrator.');
  }

  return {
    agent, role, effort, sandbox, account, pool, excludeOrchestrator,
    model: model ?? preset.model ?? agentConfig.defaultModel ?? config.defaultModel ?? null,
    schema: schema === undefined ? preset.schema ?? agentConfig.defaultSchema ?? config.defaultSchema ?? null : schema,
    quotaCost5h: preset.quotaCost5h ?? agentConfig.defaultQuotaCost5h ?? config.defaultQuotaCost5h ?? null,
    instructions: preset.instructions ?? agentConfig.instructions ?? config.instructions ?? null,
    cwd: path.resolve(cwd ?? preset.cwd ?? agentConfig.cwd ?? config.cwd ?? process.cwd()),
    noProtocol: noProtocol ?? preset.noProtocol ?? agentConfig.noProtocol ?? config.noProtocol ?? false
  };
}
