import { TASK_STATUS } from '../contracts.mjs';

const runOptions = 'agent role model effort prompt-file detach cwd sandbox write danger schema account pool exclude-orchestrator no-protocol json';

export const commands = {
  run: ['[prompt...]', `${runOptions} owner dry-run`, 'Start an agent task.', 0, Infinity],
  resume: ['<taskId> [prompt...]', runOptions, 'Continue an existing task.', 1, Infinity],
  ps: ['', 'running all status agent cwd owner limit json', 'List tasks.', 0, 0],
  show: ['<taskId>', 'json', 'Show task metadata, recent events, and result.', 1, 1],
  logs: ['<taskId>', 'follow raw', 'Read or follow task logs.', 1, 1],
  watch: ['<taskId...>', 'any all wake-on-alert silence-timeout-ms timeout-ms poll-interval-ms watcher-key json', 'Wait for task completion or an alert.', 1, Infinity],
  result: ['<taskId>', 'raw json', 'Read the current run result.', 1, 1],
  cancel: ['<taskId>', 'reason json', 'Cancel an active task.', 1, 1],
  top: ['', '', 'Open the terminal monitor.', 0, 0],
  ui: ['', 'port host no-open', 'Start the local web dashboard.', 0, 0],
  mcp: ['', '', 'Serve MCP over stdio.', 0, 0],
  roles: ['', 'json', 'List configured roles.', 0, 0],
  agents: ['', 'json', 'List registered agents and availability.', 0, 0],
  accounts: ['[agent]', 'json', 'List configured accounts.', 0, 1],
  quota: ['[agent]', 'json', 'Show account quota and activity.', 0, 1],
  gc: ['', 'json', 'Mark tasks with missing workers as lost.', 0, 0],
  init: ['', 'no-import-codex force json', 'Initialize the configuration.', 0, 0],
  help: ['[command]', '', 'Show command help.', 0, 1],
  __worker: ['<taskId>', 'run', 'Run a prepared task.', 1, 1]
};

const aliases = new Map([['task', 'run'], ['ls', 'ps'], ['status', 'ps']]);
export const canonicalCommand = name => aliases.get(name) ?? name;

export const optionSpecs = {
  agent: ['a', 'id'], role: ['r', 'name'], model: ['m', 'name'], effort: ['e', 'level'],
  'prompt-file': ['f', 'path'], detach: ['d'], cwd: ['C', 'dir'], port: ['p', 'number'],
  help: ['h'], version: ['v'], sandbox: ['', 'mode'], write: [], danger: [], schema: ['', 'preset|path'],
  account: ['', 'alias'], pool: ['', 'a,b'], 'exclude-orchestrator': [], 'no-protocol': [],
  owner: ['', 'id'], 'dry-run': [], json: [], running: [], all: [], status: ['', 'st'], limit: ['', 'n'],
  follow: ['F'], raw: [], any: [], 'wake-on-alert': [], 'silence-timeout-ms': ['', 'ms'],
  'timeout-ms': ['', 'ms'], 'poll-interval-ms': ['', 'ms'], 'watcher-key': ['', 'key'],
  reason: ['', 'text'], host: ['', 'addr'], 'no-open': [], 'no-import-codex': [], force: [], run: ['', 'n']
};

const shorts = new Map(Object.entries(optionSpecs).filter(([, [short]]) => short).map(([name, [short]]) => [short, name]));
const numbers = new Map([
  ['port', [0, 65535]], ['limit', [0]], ['silence-timeout-ms', [0]], ['timeout-ms', [0]],
  ['poll-interval-ms', [1, 2147483647]], ['run', [1]]
]);
const optionKey = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

function parseValue(name, value) {
  if (!value?.trim()) throw new Error(`--${name} requires a non-empty value.`);
  if (name === 'status' && !Object.values(TASK_STATUS).includes(value)) {
    throw new Error(`Invalid --status '${value}'. Use ${Object.values(TASK_STATUS).join(', ')}.`);
  }
  if (name === 'pool' && value.split(',').some(alias => !alias.trim())) {
    throw new Error('--pool requires a comma-separated list of account aliases.');
  }
  if (!numbers.has(name)) return value;
  const [min, max = Number.MAX_SAFE_INTEGER] = numbers.get(name);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`--${name} requires an integer from ${min} to ${max}.`);
  }
  return number;
}

export function parseArgs(argv) {
  const beginsWithCommand = argv[0] && !argv[0].startsWith('-');
  const command = beginsWithCommand ? canonicalCommand(argv[0]) : 'help';
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command '${argv[0]}'. See aic --help.`);
  const [usage, flags, , min, max] = commands[command];
  const allowed = new Set([...flags.split(' ').filter(Boolean), 'help', 'version']);
  const options = {};
  const positionals = [];
  for (let index = beginsWithCommand ? 1 : 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token === '-' || !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    const equals = token.indexOf('=');
    const flag = equals < 0 ? token : token.slice(0, equals);
    let value = equals < 0 ? undefined : token.slice(equals + 1);
    const long = flag.startsWith('--');
    const name = long ? flag.slice(2) : flag === '-f' && command === 'logs' ? 'follow' : shorts.get(flag.slice(1));
    let key = name;
    let enabled = true;
    if (long && !Object.hasOwn(optionSpecs, name)) {
      if (name.startsWith('no-')) {
        key = name.slice(3);
        enabled = false;
      } else if (Object.hasOwn(optionSpecs, `no-${name}`)) {
        key = `no-${name}`;
        enabled = false;
      }
    }
    if (!allowed.has(key) || (!enabled && optionSpecs[key][1])) {
      throw new Error(`Unknown option '${flag}' for ${command}. See aic ${command} --help.`);
    }
    if (optionSpecs[key][1]) {
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined || value.startsWith('-')) throw new Error(`--${key} requires a value.`);
        index++;
      }
      options[optionKey(key)] = parseValue(key, value);
      continue;
    }
    if (value !== undefined) {
      if (value !== 'true' && value !== 'false') throw new Error(`'${flag}' accepts only true or false.`);
      if (value === 'false') enabled = !enabled;
    }
    options[optionKey(key)] = enabled;
  }
  if (!options.help && !options.version && (positionals.length < min || positionals.length > max)) {
    throw new Error(`Expected aic ${command}${usage ? ` ${usage}` : ''}.`);
  }
  return { command, options, positionals };
}
