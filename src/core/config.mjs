import { DEFAULT_AGY_AUTH_MODE, isValidAgyAuthMode } from '../adapters/agy/quota.mjs';
import { fileAccountHome } from '../adapters/agy/home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACCOUNT_PRIORITIES, DEFAULT_ACCOUNT_PRIORITY, DEFAULT_KEEPALIVE, DEFAULT_WATCHDOG, SANDBOX_MODES, VALID_EFFORTS
} from '../contracts.mjs';
import { atomicWriteJsonSync, stripBom } from '../utils/fs.mjs';
import { acquirePidLockSync } from '../utils/lock.mjs';
import { detectHostSessionId } from './sessions.mjs';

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
    for (const name of ['args', 'resumeArgs', 'versionArgs', 'accountArgs']) checkField(adapter, name, field, stringArray, 'an array of strings');
    checkField(adapter, 'accountHomeEnv', field, value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value), 'an environment variable name');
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

export function validateAdapterDefinition(definition) {
  validateAdapters([definition]);
}

function validateAccountEntries(entries, field, { agentId } = {}) {
  requireObject(entries, field);
  const authModes = new Set();
  const agyHomes = new Set();
  for (const [alias, account] of Object.entries(entries)) {
    if (account === null) continue;
    const accountField = field + '.' + alias;
    const legacy = typeof account === 'string';
    if (!legacy) requireObject(account, accountField);
    if (agentId === 'agy') {
      if (!legacy) {
        checkField(account, 'home', accountField, value => typeof value === 'string', 'a string');
        checkField(account, 'authMode', accountField, isValidAgyAuthMode, 'unified, isolated or file');
        if (account.authMode && account.authMode !== DEFAULT_AGY_AUTH_MODE) {
          checkField(account, 'home', accountField, nonempty, 'a nonempty AGY account home');
        }
        if (!Object.hasOwn(account, 'home') && !Object.hasOwn(account, 'authMode')) {
          expect(account.authMode, isValidAgyAuthMode, accountField + '.authMode', 'unified, isolated or file');
        }
      }
      const mode = account.authMode ?? DEFAULT_AGY_AUTH_MODE;
      const home = fileAccountHome(account);
      if (home) {
        let resolved = home;
        try { resolved = fs.realpathSync.native(home); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (agyHomes.has(key)) throw new TypeError(`${accountField}: duplicate agy account home.`);
        agyHomes.add(key);
      } else {
        if (authModes.has(mode)) throw new TypeError(`${accountField}: duplicate agy authMode '${mode}'.`);
        authModes.add(mode);
      }
    } else if (!legacy) {
      expect(account.home, value => typeof value === 'string', accountField + '.home', 'a string');
    }
    if (legacy) continue;
    checkField(account, 'enabled', accountField, value => typeof value === 'boolean', 'a boolean');
    checkField(account, 'exclusive', accountField, value => typeof value === 'boolean', 'a boolean');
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
    validateAccountEntries(entries, 'accounts.' + agentId, { agentId });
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
  checkField(role, 'noDelegation', field,
    allowNullDefaults ? value => value === null || typeof value === 'boolean' : value => typeof value === 'boolean',
    (allowNullDefaults ? 'null or ' : '') + 'a boolean');
  checkField(role, 'keepAlive', field,
    value => value === null || typeof value === 'boolean' || plainObject(value),
    'null, a boolean, or an object');
  const stringKeys = allowAgent
    ? ['agent', 'account', 'model', 'description', 'instructions']
    : ['account', 'model', 'description', 'instructions'];
  for (const key of stringKeys) {
    checkField(role, key, field, nullableString, 'null or a string');
  }
}

export function validateRoles(candidate) {
  requireObject(candidate, 'roles');
  for (const [name, role] of Object.entries(candidate)) {
    if (role === null) continue;
    const field = 'roles.' + name;
    validateRoleEntry(role, field);
    checkField(role, 'routingMode', field, enumCheck(['distribution', 'sequential']), 'distribution or sequential');
    checkField(role, 'mainPosition', field,
      value => Number.isSafeInteger(value) && value >= 0 && value <= (role.candidates?.length ?? 0),
      'an integer from zero to the number of sub-agents');
    if (!Object.hasOwn(role, 'candidates')) continue;
    expect(role.candidates, Array.isArray, field + '.candidates', 'an array');
    const ids = new Set(['main']);
    for (const [index, entry] of role.candidates.entries()) {
      const entryField = `${field}.candidates[${index}]`;
      validateRoleEntry(entry, entryField, { allowNullDefaults: true });
      expect(entry.id, value => nonempty(value) && !ids.has(value), entryField + '.id', 'a unique candidate ID');
      expect(entry.agent, nonempty, entryField + '.agent', 'a nonempty agent ID');
      ids.add(entry.id);
    }
  }
}

export function validateConfig(candidate) {
  requireObject(candidate, 'config');
  const sandbox = enumCheck(SANDBOX_MODES);
  const effort = enumCheck(VALID_EFFORTS);
  checkField(candidate, 'roleOrder', '', value => Array.isArray(value) && value.every(nonempty)
    && new Set(value).size === value.length, 'an array of unique role names');
  for (const name of ['watchdog', 'roles', 'agents']) checkField(candidate, name, '', plainObject, 'an object');
  for (const key of Object.keys(DEFAULT_WATCHDOG)) {
    checkField(candidate.watchdog ?? {}, key, 'watchdog',
      value => Number.isSafeInteger(value) && value >= 0, 'a nonnegative safe integer');
  }
  if (Object.hasOwn(candidate, 'roles')) validateRoles(candidate.roles);
  for (const [id, agent] of Object.entries(candidate.agents ?? {})) {
    const field = 'agents.' + id;
    requireObject(agent, field);
    checkField(agent, 'executable', field, nonempty, 'a nonempty executable command');
    checkField(agent, 'useBuiltinConnection', field, value => typeof value === 'boolean', 'a boolean');
    checkField(agent, 'quotaCommand', field, value => value === null || nonempty(value)
      || (stringArray(value) && nonempty(value[0])), 'null, a nonempty string, or a string array starting with a command');
    checkField(agent, 'accounts', field, value => value === null || plainObject(value), 'null or an object');
    if (plainObject(agent.accounts)) validateAccountEntries(agent.accounts, field + '.accounts', { agentId: id });
  }
  if (Object.hasOwn(candidate, 'customAdapters')) validateAdapters(candidate.customAdapters);
}

export function resolveHomeDir(env = process.env) {
  return env.AI_COMPANION_HOME || path.join(os.homedir(), '.agents', '.ai-companion');
}

export function accountsPath(homeDir = resolveHomeDir()) {
  return path.join(homeDir, 'accounts.json');
}

export function rolesPath(homeDir = resolveHomeDir()) {
  return path.join(homeDir, 'roles.json');
}

export function getDefaultConfig() {
  const agentDefaults = () => ({ accounts: {} });
  return {
    watchdog: { ...DEFAULT_WATCHDOG },
    roles: {
      architect: {
        description: '소프트웨어 구조를 설계하고 작업계획서·후속 지시를 작성한다',
        instructions: '제품 소스 코드는 직접 수정하지 않는다. 요구사항과 코드베이스를 분석해 공유 인터페이스, 모듈 구조, 책임 배치, 데이터 흐름을 설계하고, 다음에 수행할 할 일 목록(ID, 목표, 대상 파일:라인번호, 순서·의존성, 완료 기준, 검증 명령)을 정리한다. 직전 작업 결과를 보고받으면 목표 달성 여부와 결함을 판단해 status(continue / needs_input / completed / blocked)로 판정한다.',
        agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium', sandbox: 'read-only',
        quotaCost5h: 20, keepAlive: true
      },
      explore: {
        description: '코드베이스 탐색 및 흐름 조사 (읽기 전용)',
        instructions: '파일을 수정하지 않는다. 주어진 목적·질문·범위에 맞춰 코드 흐름과 근거(파일:라인번호)를 조사한다.',
        agent: 'codex', model: 'gpt-6-luna', effort: 'xhigh', sandbox: 'read-only',
        quotaCost5h: 5, noDelegation: true
      },
      implement: {
        description: '핵심 로직 구현 및 다중 파일 수정',
        instructions: '지정된 수정 허용 경로 안에서 확정된 설계대로 구현·수정한다. 설계 변경이나 요구사항 충돌이 필요하면 임의로 결정하지 말고 근거와 함께 보고하고 종료한다.',
        agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', sandbox: 'danger',
        quotaCost5h: 20
      },
      'create-test': {
        description: '새 테스트 작성 및 실행',
        instructions: '요구사항과 변경 요약에 맞는 새 테스트를 작성하고 필요한 범위에서 실행해 검증한다. 수정은 테스트 파일로 제한하며 제품 소스는 수정하지 않는다. 새 테스트 케이스마다 당시 계약·이유·근거를 코드 주석으로 남긴다. 기존 snapshot 갱신, assertion 약화, skip/only 사용은 금지한다. 사양 판단이 필요하거나 제품 버그가 발견되면 중단하고 보고한다.',
        agent: 'codex', model: 'gpt-6-luna', effort: 'max', sandbox: 'danger',
        quotaCost5h: 5, noDelegation: true
      },
      'verify-ui': {
        description: '브라우저 화면 관찰 및 UI 검증',
        instructions: '실제 브라우저 화면을 관찰해 레이아웃·상태·콘솔/네트워크 오류와 인터랙션을 검증한다. 제품 소스는 수정하지 않고 확인한 사실과 재현 근거 중심으로 보고한다.',
        agent: 'codex', model: 'gpt-6-luna', effort: 'high', sandbox: 'workspace-write',
        quotaCost5h: 5, noDelegation: true
      },
      hard: {
        description: '고난이도 구현·버그 원인 조사·교차 검토',
        instructions: '주어진 작업(고난이도 구현·원인 조사·교차 검토)을 수행한다. 수정 작업은 허용 경로 안에서 확정된 설계대로 진행하고, 조사·검토 작업은 파일을 수정하지 않으며 근거 중심으로 보고한다. 설계 변경이나 요구사항 충돌 시 임의로 결정하지 말고 근거와 함께 보고하고 종료한다.',
        agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', sandbox: 'danger', quotaCost5h: 20
      },
      normal: {
        description: '일반 구현 및 다파일 변경',
        instructions: '확정된 규칙과 허용 범위 안에서 변경·처리를 수행한다. 규칙이 모호하거나 범위를 벗어나면 임의로 판단하지 말고 보고하고 종료한다.',
        agent: 'codex', model: 'gpt-6.1-terra', effort: 'high', sandbox: 'danger', quotaCost5h: 10
      },
      light: {
        description: '기계적 다파일 변경·대량 처리·경량 작업',
        instructions: '확정된 변환 규칙과 허용 범위 안에서 기계적·반복 작업을 처리한다. 읽기 전용 작업이면 파일을 수정하지 않는다. 규칙에 없는 예외를 만나면 임의로 판단하지 말고 보고한다.',
        agent: 'codex', model: 'gpt-6-luna', effort: 'max', sandbox: 'danger', quotaCost5h: 5, noDelegation: true
      }
    },
    agents: {
      codex: {
        weeklyPercentPerFull5h: 100 / 7, defaultQuotaCost5h: 10,
        accounts: {}, quotaCommand: null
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

function stripLegacySchema(entry) {
  if (!object(entry) || (!Object.hasOwn(entry, 'schema') && !Object.hasOwn(entry, 'finalReportSchema'))) return entry;
  const { schema: _s, finalReportSchema: _f, ...rest } = entry;
  return rest;
}

function normalizeRoleEntry(role) {
  if (!object(role)) return role;
  const next = stripLegacySchema(role);
  if (Array.isArray(next.candidates)) {
    return { ...next, candidates: next.candidates.map(stripLegacySchema) };
  }
  return next;
}

function normalizeRolesMap(roles) {
  if (!object(roles)) return roles;
  return Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, normalizeRoleEntry(role)]));
}

const LEGACY_CONFIG_DEFAULTS = ['defaultAgent', 'defaultSandbox', 'defaultModel', 'defaultEffort', 'defaultAccount', 'defaultPool', 'defaultExclude'];

function stripLegacyDefaults(entry) {
  if (!object(entry)) return entry;
  const next = { ...entry };
  for (const key of LEGACY_CONFIG_DEFAULTS) delete next[key];
  return next;
}

function normalizeConfigSchemas(config) {
  if (!object(config)) return config;
  const next = stripLegacyDefaults(config);
  if (Object.hasOwn(next, 'roles')) next.roles = normalizeRolesMap(next.roles);
  if (object(next.agents)) {
    next.agents = Object.fromEntries(Object.entries(next.agents).map(([id, agent]) => {
      if (!object(agent)) return [id, agent];
      const cleaned = stripLegacyDefaults(agent);
      delete cleaned.roles;
      if (id === 'agy') delete cleaned.homeLinks;
      return [id, cleaned];
    }));
  }
  return next;
}

function readConfigFile(file) {
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (!object(data)) throw new Error('Expected a configuration object.');
    return normalizeConfigSchemas(data);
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
    return normalizeRolesMap(data);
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
  const cleaned = normalizeRolesMap(stripNullEntries(roles));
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
        config.agents[id] = { accounts: stripNullEntries(entries) };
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
  const normalized = normalizeConfigSchemas(nextConfig);
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    const { configWithoutAccounts, accountsMap } = extractAccounts(normalized);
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
      sandboxModes: SANDBOX_MODES, validEfforts: VALID_EFFORTS,
      accountPriorities: ACCOUNT_PRIORITIES, defaultAccountPriority: DEFAULT_ACCOUNT_PRIORITY
    }
  };
}

export function initConfig({ homeDir = resolveHomeDir(), force = false } = {}) {
  const file = path.join(homeDir, 'config.json');
  const release = acquirePidLockSync(file + '.lock');
  if (!release) throw new Error('Timed out acquiring config lock: ' + file);
  try {
    if (!force && fs.existsSync(file)) return loadConfig({ homeDir });
    const config = getDefaultConfig();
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
  const roles = config.roles ?? {};
  return [...new Set([...(config.roleOrder ?? []), ...Object.keys(roles)])]
    .filter(name => Object.hasOwn(roles, name) && object(roles[name]))
    .map(name => ({ ...roles[name], name }));
}

const presentString = value => typeof value === 'string' && value.trim() ? value : null;

export function resolveExecutionPlan({
  config, role = null, roleCandidate, agent, model, effort, sandbox, account, pool, exclude, excludeOrchestrator, cwd, noProtocol, session, doc, docOnly = false,
  keepAlive, keepAliveIntervalMs, keepAliveIdleMs, env = process.env, fallbackSession = null
}) {
  const preset = role === null ? {} : Object.hasOwn(config.roles ?? {}, role) ? config.roles[role] : null;
  if (!object(preset)) throw new Error('Unknown role: ' + role);

  agent = presentString(agent) ?? presentString(preset.agent) ?? null;
  if (!agent) throw new Error('An agent is required. Specify --agent or a role with an agent configured.');
  const agentConfig = Object.hasOwn(config.agents ?? {}, agent) ? config.agents[agent] ?? {} : {};
  let effectivePreset = preset;
  if (roleCandidate && roleCandidate.id !== 'main') {
    effectivePreset = { ...effectivePreset };
    for (const key of ['model', 'effort', 'sandbox', 'quotaCost5h', 'account']) {
      effectivePreset[key] = Object.hasOwn(roleCandidate, key) ? roleCandidate[key] : undefined;
    }
  }

  const resolvedModel = presentString(model) ?? presentString(effectivePreset.model) ?? null;
  if (!resolvedModel) throw new Error('A model is required. Specify --model or a role with a model configured.');
  effort ??= effectivePreset.effort ?? null;
  if (!effort) throw new Error('An effort level is required. Specify --effort or a role with effort configured.');
  if (!VALID_EFFORTS.includes(effort)) throw new Error('Invalid effort: ' + effort + '. Use ' + VALID_EFFORTS.join(', '));
  sandbox ??= effectivePreset.sandbox ?? null;
  if (!sandbox) throw new Error('A sandbox mode is required. Specify --sandbox, --write, --danger, or a role with sandbox configured.');
  if (!SANDBOX_MODES.includes(sandbox)) throw new Error('Invalid sandbox: ' + sandbox + '. Use ' + SANDBOX_MODES.join(', '));
  const explicitAccount = presentString(account);
  const explicitPool = pool !== undefined && pool !== null;
  const explicitExclude = exclude !== undefined && exclude !== null;
  const explicitExcludeOrchestrator = excludeOrchestrator === true;
  account = explicitAccount ?? presentString(effectivePreset.account) ?? null;
  if (explicitAccount !== null && (explicitPool || explicitExclude || explicitExcludeOrchestrator)) {
    throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
  }
  if (explicitAccount === null && account !== null) {
    if (explicitPool || explicitExclude) {
      throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
    }
    pool = null;
    exclude = null;
    excludeOrchestrator = false;
  } else {
    pool ??= effectivePreset.pool ?? null;
    exclude ??= effectivePreset.exclude ?? null;
    excludeOrchestrator ??= effectivePreset.excludeOrchestrator ?? false;
    if (account !== null && (pool !== null || exclude !== null || excludeOrchestrator)) {
      throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
    }
  }

  const rawKeepAlive = keepAlive !== undefined ? keepAlive : (effectivePreset.keepAlive ?? preset.keepAlive ?? null);
  const resolvedKeepAlive = rawKeepAlive === false
    ? null
    : (rawKeepAlive === true || plainObject(rawKeepAlive) || keepAliveIntervalMs !== undefined || keepAliveIdleMs !== undefined)
      ? {
          enabled: true,
          intervalMs: keepAliveIntervalMs ?? rawKeepAlive?.intervalMs ?? DEFAULT_KEEPALIVE.intervalMs,
          idleStopMs: keepAliveIdleMs ?? rawKeepAlive?.idleStopMs ?? DEFAULT_KEEPALIVE.idleStopMs,
          pollIntervalMs: rawKeepAlive?.pollIntervalMs ?? DEFAULT_KEEPALIVE.pollIntervalMs,
          maxPings: rawKeepAlive?.maxPings ?? DEFAULT_KEEPALIVE.maxPings
        }
      : null;

  const resolvedDoc = presentString(doc);
  if (docOnly && !resolvedDoc) throw new Error('--doc-only requires --doc.');
  const resolvedSession = presentString(session)
    ?? (resolvedDoc ? (detectHostSessionId(env) ?? presentString(fallbackSession)) : null);

  return {
    agent, role, effort, sandbox, account, accountPinned: account !== null, pool, exclude, excludeOrchestrator,
    model: resolvedModel,
    quotaCost5h: effectivePreset.quotaCost5h ?? agentConfig.defaultQuotaCost5h ?? config.defaultQuotaCost5h ?? null,
    instructions: effectivePreset.instructions ?? agentConfig.instructions ?? config.instructions ?? null,
    cwd: path.resolve(cwd ?? effectivePreset.cwd ?? agentConfig.cwd ?? config.cwd ?? process.cwd()),
    noProtocol: noProtocol ?? effectivePreset.noProtocol ?? agentConfig.noProtocol ?? config.noProtocol ?? false,
    noDelegation: (effectivePreset.noDelegation ?? preset.noDelegation) === true,
    session: resolvedSession,
    doc: resolvedDoc,
    docOnly: Boolean(docOnly),
    keepAlive: resolvedKeepAlive
  };
}
