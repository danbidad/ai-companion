import { TASK_STATUS } from '../contracts.mjs';

const executionOptions = 'agent role model effort detach cwd sandbox write danger account pool exclude exclude-orchestrator no-protocol session doc doc-only keep-alive keep-alive-interval-ms keep-alive-idle-ms json';

export const commands = {
  run: ['[prompt...]', `${executionOptions} prompt prompt-file owner dry-run`, 'Start an agent task (blocking, or background with -d).', 0, Infinity],
  resume: ['<taskId> [prompt...]', `${executionOptions} prompt prompt-file`, 'Continue an existing task, optionally with a follow-up prompt.', 1, Infinity],
  session: ['<list|path> [id]', 'cwd limit json', 'Inspect per-session document workspaces auto-created by --doc.', 1, 2],
  keepalive: ['<status|stop> <taskId>', 'reason json', 'Inspect or stop automatic cache keep-alive for a task.', 2, 2],
  ps: ['', 'running all status agent role account cwd owner days query limit json', 'List tasks with date and search filters.', 0, 0],
  show: ['<taskId>', 'json', 'Show task metadata, recent events, and result.', 1, 1],
  logs: ['<taskId>', 'follow raw tool-call', 'Read or follow task logs.', 1, 1],
  watch: ['<taskId...>', 'any all wake-on-alert silence-timeout-ms timeout-ms poll-interval-ms watcher-key json', 'Wait for task completion or an alert.', 1, Infinity],
  result: ['<taskId>', 'raw json', 'Read the current run result.', 1, 1],
  cancel: ['<taskId>', 'reason json', 'Cancel (stop) an active task.', 1, 1],
  top: ['', '', 'Open the terminal monitor.', 0, 0],
  ui: ['', 'port host no-open', 'Start the local web dashboard.', 0, 0],
  mcp: ['', '', 'Serve MCP tools over stdio for AI clients.', 0, 0],
  roles: ['', 'json', 'List configured roles.', 0, 0],
  agents: ['', 'json', 'List registered agents and availability.', 0, 0],
  accounts: ['[agent]', 'json', 'List configured accounts per agent.', 0, 1],
  shell: ['<agent> <account>', '', 'Open an interactive shell for a registered CLI account.', 2, 2],
  quota: ['[agent]', 'json', 'Show remaining account quota and activity.', 0, 1],
  gc: ['', 'json', 'Mark tasks with missing workers as lost.', 0, 0],
  init: ['', 'force json', 'Create default config, roles, and accounts files.', 0, 0],
  help: ['[command|topic|keywords...]', 'json', 'Show help, topics, or search help by keyword.', 0, Infinity],
  __worker: ['<taskId>', 'run', 'Run a prepared task.', 1, 1],
  __keepalive: ['<taskId>', '', 'Run the background cache keep-alive loop for a task.', 1, 1]
};

export const commandAliases = new Map([['task', 'run'], ['ls', 'ps'], ['status', 'ps']]);
export const canonicalCommand = name => commandAliases.get(name) ?? name;

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** Closest candidate within a small edit distance, or a candidate that contains / is contained in the input. */
export function closest(input, candidates) {
  let best = null;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const score = candidate.startsWith(input) || input.startsWith(candidate) ? 0.5 : distance(input, candidate);
    if (score < bestScore) [best, bestScore] = [candidate, score];
  }
  return bestScore <= Math.max(1, Math.floor(input.length / 3)) ? best : null;
}

function unknownCommandMessage(name) {
  const visible = [...Object.keys(commands).filter(command => !command.startsWith('__')), ...commandAliases.keys()];
  const guess = closest(name, visible);
  return `Unknown command '${name}'.${guess ? ` Did you mean '${canonicalCommand(guess)}'?` : ''}`
    + ` Run 'aic help' for the command list or 'aic help ${name}' to search help.`;
}

function commandsAccepting(optionName) {
  return Object.entries(commands)
    .filter(([name, [, flags]]) => !name.startsWith('__') && flags.split(' ').includes(optionName))
    .map(([name]) => name);
}

function unknownOptionMessage(flag, command, allowed) {
  const bare = flag.replace(/^-+/, '');
  const guess = flag.startsWith('--') ? closest(bare, [...allowed]) : null;
  const elsewhere = Object.hasOwn(optionSpecs, bare) ? commandsAccepting(bare) : [];
  const globalGuess = !guess && !elsewhere.length && flag.startsWith('--')
    ? closest(bare, Object.keys(optionSpecs).filter(name => name !== 'run'))
    : null;
  const globalCommands = globalGuess ? commandsAccepting(globalGuess) : [];
  return `Unknown option '${flag}' for ${command}.`
    + (guess ? ` Did you mean '--${guess}'?` : '')
    + (elsewhere.length ? ` '--${bare}' is accepted by: ${elsewhere.join(', ')}.` : '')
    + (globalCommands.length ? ` Did you mean '--${globalGuess}' (accepted by: ${globalCommands.join(', ')})?` : '')
    + ` See aic ${command} --help.`;
}

export const optionSpecs = {
  agent: ['a', 'id'], role: ['r', 'name'], model: ['m', 'name'], effort: ['e', 'level'],
  prompt: ['p', 'text'], 'prompt-file': ['f', 'path'], detach: ['d'], cwd: ['C', 'dir'], port: ['p', 'number'],
  help: ['h'], version: ['v'], sandbox: ['', 'mode'], write: [], danger: [],
  account: ['', 'alias'], pool: ['', 'a,b'], exclude: ['', 'a,b'], 'exclude-orchestrator': [], 'no-protocol': [],
  session: ['', 'id'], doc: ['', 'name'], 'doc-only': [],
  'keep-alive': [], 'keep-alive-interval-ms': ['', 'ms'], 'keep-alive-idle-ms': ['', 'ms'],
  owner: ['', 'id'], 'dry-run': [], json: [], running: [], all: [], status: ['', 'st'], limit: ['', 'n'],
  days: ['', 'n'], query: ['q', 'text'],
  follow: ['F'], raw: [], 'tool-call': ['', 'id'], any: [], 'wake-on-alert': [], 'silence-timeout-ms': ['', 'ms'],
  'timeout-ms': ['', 'ms'], 'poll-interval-ms': ['', 'ms'], 'watcher-key': ['', 'key'],
  reason: ['', 'text'], host: ['', 'addr'], 'no-open': [], force: [], run: ['', 'n']
};

const numbers = new Map([
  ['port', [0, 65535]], ['limit', [0]], ['days', [1]], ['silence-timeout-ms', [0]], ['timeout-ms', [0]],
  ['poll-interval-ms', [1, 2147483647]], ['run', [1]],
  ['keep-alive-interval-ms', [1000, 2147483647]], ['keep-alive-idle-ms', [1000, 2147483647]]
]);
const optionKey = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

function parseValue(name, value) {
  if (!value?.trim()) throw new Error(`--${name} requires a non-empty value.`);
  if (name === 'status' && !Object.values(TASK_STATUS).includes(value)) {
    throw new Error(`Invalid --status '${value}'. Use ${Object.values(TASK_STATUS).join(', ')}.`);
  }
  if ((name === 'pool' || name === 'exclude') && value.split(',').some(alias => !alias.trim())) {
    throw new Error(`--${name} requires a comma-separated list of account aliases.`);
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
  if (!Object.hasOwn(commands, command)) throw new Error(unknownCommandMessage(argv[0]));
  const [usage, flags, , min, max] = commands[command];
  const allowed = new Set([...flags.split(' ').filter(Boolean), 'help', 'version']);
  const shorts = new Map();
  for (const name of allowed) {
    const [short] = optionSpecs[name];
    if (short) shorts.set(short, name);
  }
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
      throw new Error(unknownOptionMessage(flag, command, allowed));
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
    throw new Error(`Expected aic ${command}${usage ? ` ${usage}` : ''}. See aic help ${command} for examples.`);
  }
  if (options.prompt !== undefined && (options.promptFile !== undefined || positionals.length > min)) {
    throw new Error('Use --prompt by itself for prompt text, without --prompt-file or positional prompt text. Quote the text as one argument.');
  }
  return { command, options, positionals };
}
