/**
 * Help catalog for the aic CLI.
 *
 * Every command, option, and topic carries a description, examples, related entries, and search keywords so that
 * humans and AI agents can find the right feature with `aic help <keyword>` or dump everything with `aic help all`.
 */
import { REPORT_STATUSES, SANDBOX_MODES, TASK_STATUS, VALID_EFFORTS, WARNING_TYPES } from '../contracts.mjs';
import { canonicalCommand, closest, commandAliases, commands, optionSpecs } from './args.mjs';

const BUILTIN_AGENTS = 'codex, claude, agy, opencode, copilot, command-code';
const STATUSES = Object.values(TASK_STATUS).join(', ');

/** Default option descriptions. Commands may override them in commandDocs[command].options. */
export const optionDocs = {
  agent: `Agent adapter to run (${BUILTIN_AGENTS}, or a custom adapter id). Overrides the role's agent. List with: aic agents.`,
  role: 'Role preset from roles.json that supplies agent, model, effort, sandbox, and instructions. List with: aic roles.',
  model: 'Model name passed to the agent (required unless provided by --role; no default).',
  effort: `Reasoning effort: ${VALID_EFFORTS.join(', ')} (required unless provided by --role; no default).`,
  prompt: 'Pass the prompt as one quoted string. Use --prompt="-text" for text starting with a dash.',
  'prompt-file': 'Read the prompt from a UTF-8 file.',
  detach: 'Start a background worker and return the task ID and account once assignment is resolved. Follow up with aic watch.',
  cwd: 'Working directory for the agent (default: current directory, or the role/config cwd).',
  sandbox: `Sandbox mode: ${SANDBOX_MODES.join(', ')} (required unless provided by --role; no default). Mutually exclusive with --write/--danger.`,
  write: 'Shortcut for --sandbox workspace-write (agent may edit files in the working directory).',
  danger: 'Shortcut for --sandbox danger (no sandbox; agent may run any command). Use with care.',
  account: 'Use exactly this account alias. Cannot be combined with --pool, --exclude, or --exclude-orchestrator.',
  pool: 'Comma-separated account aliases to choose from (quota-aware selection). Example: --pool worker-a,worker-b.',
  exclude: 'Comma-separated account aliases never to use. Example: --exclude worker-a.',
  'exclude-orchestrator': 'Never pick the account the calling orchestrator itself is logged in with (avoids draining its quota).',
  'no-protocol': 'Do not inject the worker reporting protocol ([진행 n/N] progress lines) into the prompt. Useful for simple CLIs.',
  session: 'Explicit session workspace ID override. Normally omitted because --doc auto-detects the current host chat session ID.',
  doc: 'Save this task result as a markdown file inside ~/.agents/.ai-companion/sessions/<hostSessionId>/ (auto-creates the workspace from the current chat session ID).',
  'doc-only': 'With --doc, save the final report to resultDoc and omit rawOutput (null) from JSON/MCP responses, returning only reportStatus, reportSummary, and resultDoc.',
  'keep-alive': 'Automatically refresh this task\'s prompt cache while its session is active, stopping once idle (use --no-keep-alive to disable).',
  'keep-alive-interval-ms': 'Cache refresh ping interval in ms when keep-alive is active (default 2700000 = 45m).',
  'keep-alive-idle-ms': 'Auto-stop keep-alive after this many ms with no active workers or activity in the session (default 3600000 = 60m).',
  json: 'Print machine-readable JSON instead of human-readable text.',
  owner: 'Free-form owner tag stored on the task. Filter later with aic ps --owner <id>.',
  'dry-run': 'Resolve role, agent, model, sandbox, and account selection, print the plan, and do not start anything.',
  running: 'Show only active (starting/running) tasks.',
  all: 'Remove the default limit of 20 tasks.',
  status: `Filter by task status: ${STATUSES}.`,
  limit: 'Maximum number of tasks to list (default 20).',
  days: 'Include this many local calendar days, including today, plus active tasks.',
  query: 'Search task ID, agent, account, or role by case-insensitive substring.',
  follow: 'Keep streaming new log lines until the task finishes (Ctrl+C to stop). -f is accepted for logs.',
  'tool-call': 'Print the stored details for a single tool call ID.',
  raw: 'Show the raw adapter output instead of normalized events / structured JSON.',
  any: 'Return as soon as ANY watched task finishes (default). Use --no-any or --all to wait for all.',
  'wake-on-alert': 'Also return on the first progress report (initial_report), warnings, and silence timeouts, not only on completion.',
  'silence-timeout-ms': 'Raise a watch_silence alert after this many ms without events (default 600000; 0 disables).',
  'timeout-ms': 'Give up and return status "timeout" after this many ms (default 0 = wait forever).',
  'poll-interval-ms': 'How often to poll task state, in ms (default 400).',
  'watcher-key': 'Name for the saved event cursor, so several watchers of the same task each resume from their own position.',
  reason: 'Cancellation reason recorded on the task and in its events.',
  port: 'Dashboard port (default 47821; a free port is chosen if it is busy).',
  host: 'Dashboard bind address (default 127.0.0.1).',
  'no-open': 'Do not open a browser automatically; just print the URL.',
  force: 'Overwrite existing config.json, roles.json, and accounts.json with defaults.',
  help: 'Show help for this command.',
  version: 'Print the aic version.',
  run: 'Run number to execute (internal).'
};

const groups = [
  ['run', 'Start and continue tasks'],
  ['monitor', 'Monitor tasks and read results'],
  ['config', 'Inspect configuration'],
  ['setup', 'Setup, integration, and maintenance']
];

/** Rich per-command documentation. */
export const commandDocs = {
  run: {
    group: 'run',
    details: [
      'Sends a prompt to an agent (Codex, Claude Code, Antigravity, ACP agents, or custom adapters).',
      'Without --detach the command blocks, streams progress to stderr, prints the final result to stdout,',
      'and exits with the agent\'s exit code. With --detach it waits for account assignment and prints the task ID, account, and watch commands.',
      'Settings resolve in this order: explicit option > role. agent, model, effort, and sandbox are all required (no defaults); missing values fail immediately.',
      'Use --prompt (-p) for inline text. Use only one prompt source when passing --prompt.',
      'Without --prompt, the prompt source order is positional text > --prompt-file > stdin.'
    ],
    options: {
      json: 'Print JSON. Blocking: { task, result }. With --detach: { taskId, pid, agent, account, ..., watchCommand }.'
    },
    examples: [
      ['aic run -a codex -m gpt-6.2-sol -e medium --sandbox read-only --prompt "Summarize the entry points"', 'Direct run with all 4 required options'],
      ['aic run -r explore -p "Find where config files are loaded"', 'Use a role preset (see aic roles)'],
      ['aic run -d --json -r implement -p "Add input validation to the parser"', 'Background task; parse taskId from JSON'],
      ['aic run -r hard -e high -f prompt.md', 'Use a role preset and override effort'],
      ['git diff | aic run -r explore', 'Read the prompt from stdin'],
      ['aic run --dry-run --json -r implement -p "x"', 'Preview the resolved plan and account without running'],
      ['aic run -r hard --pool worker-a,worker-b --exclude-orchestrator -p "..."', 'Restrict account selection'],
      ['aic run -r explore --prompt="--literal text starting with dashes"', 'Pass option-like prompt text']
    ],
    related: ['resume', 'watch', 'result', 'roles', 'agents', 'sandbox', 'reports', 'accounts-routing'],
    keywords: ['start', 'delegate', 'task', 'prompt', 'execute', 'spawn', 'background', 'detach', 'worker', 'subagent',
      'model', 'effort', 'sandbox', 'account', 'dry-run', 'stdin', 'prompt-file', '실행', '위임', '작업', '시작',
      '백그라운드', '프롬프트', '모델', '권한', '스키마', '계정']
  },
  resume: {
    group: 'run',
    details: [
      'Continues the original task, reusing its agent session when the adapter supports resume.',
      'The previous agent, account, model, effort, sandbox, cwd, and role are reused unless overridden.',
      'Changing --agent or --account (or rerouting with --pool/--exclude) starts a fresh agent session.',
      'Works on finished tasks too; each resume adds a new run (#2, #3, ...) to the same task ID.'
    ],
    examples: [
      ['aic resume TASK_ID', 'Continue in the same session'],
      ['aic resume TASK_ID -p "Review the previous result"', 'Send a follow-up prompt'],
      ['aic resume -d TASK_ID', 'Continue in the background'],
      ['aic resume TASK_ID -m gpt-6.2-sol -e high', 'Resume with a stronger model']
    ],
    related: ['run', 'show', 'watch', 'accounts-routing', 'reports'],
    keywords: ['continue', 'follow-up', 'followup', 'session', 'again', 'retry', 'reply', '이어서', '재개', '계속', '추가 지시']
  },
  session: {
    group: 'run',
    details: [
      'Inspects per-session document directories under ~/.agents/.ai-companion/sessions/<sessionId>/.',
      'Sessions are created automatically whenever run/resume is called with --doc <filename>, keyed by the',
      'current host chat session ID (Antigravity, Codex, Claude Code, OpenCode, or MCP session).'
    ],
    examples: [
      ['aic session list --json', 'List recent auto-created session workspaces'],
      ['aic session path', 'Print the document workspace path for the current host chat session'],
      ['aic session path SESSION_ID', 'Print the absolute path of a specific session directory']
    ],
    related: ['run', 'resume', 'result', 'config'],
    keywords: ['session', 'workspace', 'document', 'doc', 'handoff', 'artifact', '세션', '문서', '공유', '전달']
  },
  keepalive: {
    group: 'monitor',
    details: [
      'Inspects or stops automatic prompt-cache keep-alive for a task (enabled by default for the architect role when run with --session).',
      'Keep-alive sends a minimal cache-refresh ping before the 1-hour TTL expires while the session still has active work,',
      'and automatically stops when the task reaches status "done", is cancelled, or the session becomes idle.'
    ],
    examples: [
      ['aic keepalive status TASK_ID --json', 'Inspect keep-alive status, ping count, and stop reason'],
      ['aic keepalive stop TASK_ID', 'Stop automatic keep-alive immediately']
    ],
    related: ['run', 'resume', 'session', 'show'],
    keywords: ['keepalive', 'keep-alive', 'cache', 'ping', 'ttl', 'architect', '캐시', '유지', '핑']
  },
  ps: {
    group: 'monitor',
    details: ['Lists tasks updated today or yesterday plus active tasks, newest first by default.',
      'Use --all for full history, --days N to set the date range, or --limit N by itself to cap results across all dates.',
      `Status values: ${STATUSES}.`],
    examples: [
      ['aic ps --running', 'Active tasks only'],
      ['aic ps --status failed --limit 5', 'Last five failed tasks'],
      ['aic ps --agent claude --cwd . --json', 'Filter by agent and directory, JSON output'],
      ['aic ps --owner my-session', 'Tasks started with --owner my-session']
    ],
    options: { cwd: 'Only tasks whose working directory is this path.', agent: 'Only tasks run by this agent id.',
      owner: 'Only tasks tagged with this --owner value.', role: 'Only tasks with this role name.',
      account: 'Only tasks with this account alias.', all: 'Include all dates without a default result limit.',
      limit: 'Maximum number of matching tasks (default 20 with --running alone).' },
    related: ['show', 'top', 'gc'],
    keywords: ['list', 'tasks', 'status', 'running', 'history', 'find task', 'task id', '목록', '상태', '작업 목록']
  },
  show: {
    group: 'monitor',
    details: ['Prints task metadata (status, agent, model, account, session, cwd, PID, exit code, errors),',
      'the 50 most recent events, and the current result if available.'],
    examples: [['aic show TASK_ID', 'Human-readable detail'], ['aic show TASK_ID --json', '{ task, events, result }']],
    related: ['result', 'logs', 'ps'],
    keywords: ['detail', 'inspect', 'metadata', 'info', 'describe', '상세', '정보']
  },
  logs: {
    group: 'monitor',
    details: ['Prints normalized task events (progress reports, tool calls, warnings, completion).',
      'Tool events show their call IDs. Use --tool-call ID to look up the recorded details.',
      '--raw prints the raw adapter log instead. --follow keeps streaming until the task ends.'],
    examples: [['aic logs -f TASK_ID', 'Stream events live'], ['aic logs --raw TASK_ID', 'Raw adapter log for debugging'],
      ['aic logs -f --raw TASK_ID', 'Stream the raw log']],
    related: ['watch', 'show', 'top'],
    keywords: ['log', 'events', 'tail', 'stream', 'debug', 'output', 'progress', '로그', '이벤트', '진행']
  },
  watch: {
    group: 'monitor',
    details: [
      'Blocks until watched tasks finish (or alert), then prints a report. Designed for orchestrators.',
      'Default: return when ANY task finishes. --all waits for every task.',
      '--wake-on-alert also returns on the first progress report, warnings, and silence timeouts (status "alert").',
      'Event cursors are saved per task and --watcher-key, so re-running the same command continues where it stopped.',
      'Report status: completed, failed, cancelled, lost, alert, timeout, or aborted.',
      'Exit code: the triggering task\'s exit code (0 for completed), 0 for alert/timeout. See: aic help exit-codes.'
    ],
    options: { all: 'Wait until ALL watched tasks finish (same as --no-any).',
      json: 'Print { status, triggeredTaskId, alerts, tasks, results, exitCode }.' },
    examples: [
      ['aic watch TASK_ID', 'Wait for one task'],
      ['aic watch ID1 ID2 --wake-on-alert --json', 'Wake on first finish or alert; re-run to continue'],
      ['aic watch ID1 ID2 --all --timeout-ms 1800000', 'Wait for all, at most 30 minutes'],
      ['aic watch TASK_ID --silence-timeout-ms 0', 'Disable the silence alert']
    ],
    related: ['run', 'result', 'logs', 'events', 'exit-codes', 'ai'],
    keywords: ['wait', 'block', 'poll', 'alert', 'completion', 'done', 'finish', 'notify', 'parallel', 'multiple',
      'silence', 'timeout', '대기', '감시', '완료', '알림', '병렬']
  },
  result: {
    group: 'monitor',
    details: ['Prints the final report of the latest run. Use --json for reportStatus, reportSummary, and resultDoc;',
      '--raw prints the agent\'s final text instead. Fails if the task has no result yet.'],
    options: { json: 'Print the full result record (reportStatus, reportSummary, rawOutput, resultDoc, exitCode, errorMessage, ...).' },
    examples: [['aic result TASK_ID', 'Final answer'], ['aic result TASK_ID --json', 'Full result record'],
      ['aic result TASK_ID --raw', 'Raw final text even if structured output exists']],
    related: ['show', 'watch', 'resume', 'reports'],
    keywords: ['output', 'answer', 'final', 'response', 'structured', '결과', '출력', '응답']
  },
  cancel: {
    group: 'monitor',
    details: ['Stops an active task\'s worker process and marks it cancelled.'],
    examples: [['aic cancel TASK_ID --reason "Wrong direction"', 'Cancel with a reason']],
    related: ['ps', 'gc'],
    keywords: ['stop', 'kill', 'abort', 'terminate', 'interrupt', '취소', '중단', '종료']
  },
  top: {
    group: 'monitor',
    details: ['Interactive terminal monitor. Keys: j/k move, Enter opens detail, q quits. Requires a TTY.'],
    examples: [['aic top', 'Open the monitor']],
    related: ['ui', 'ps'],
    keywords: ['tui', 'monitor', 'dashboard', 'terminal', 'live', '모니터', '터미널']
  },
  ui: {
    group: 'monitor',
    details: ['Starts a local web dashboard (tasks, live events, results, config editor) and opens a browser.',
      'Runs until Ctrl+C.'],
    examples: [['aic ui', 'Start and open the browser'], ['aic ui --no-open --port 8080', 'Print URL only, custom port']],
    related: ['top'],
    keywords: ['web', 'browser', 'dashboard', 'gui', 'monitor', 'config editor', '웹', '대시보드', '브라우저']
  },
  mcp: {
    group: 'setup',
    details: ['Serves the Model Context Protocol over stdio so MCP clients (Codex, Claude, etc.) can call aic as tools.',
      'Not meant to be run interactively. See: aic help mcp-tools.'],
    examples: [['node /path/to/bin/ai-companion.mjs mcp', 'Command to register in an MCP client config']],
    related: ['run', 'watch', 'mcp-tools'],
    keywords: ['mcp', 'server', 'tools', 'integration', 'protocol', 'stdio', '연동', '서버']
  },
  roles: {
    group: 'config',
    details: ['Lists role presets (agent, model, effort, sandbox, description) from defaults and roles.json.',
      'Use a role with run -r <name>. See: aic help config.'],
    examples: [['aic roles', 'Table of roles'], ['aic roles --json', 'Includes instructions and quotaCost5h']],
    related: ['run', 'agents', 'init', 'roles-config'],
    keywords: ['role', 'preset', 'profile', 'explore', 'implement', 'create-test', 'verify-ui', '역할', '프리셋']
  },
  agents: {
    group: 'config',
    details: ['Lists registered adapters (built-in and ~/.agents/.ai-companion/adapters/), whether their CLI is installed,',
      'version, and capabilities (streaming, resume, multiAccount, quotaAware, structured output mode).'],
    examples: [['aic agents', 'Check which agents are usable'], ['aic agents --json', 'Machine-readable capabilities']],
    related: ['accounts', 'roles', 'adapters'],
    keywords: ['adapter', 'available', 'installed', 'capabilities', 'codex', 'claude', 'agy', 'opencode', 'copilot',
      '에이전트', '어댑터', '설치']
  },
  accounts: {
    group: 'config',
    details: ['Lists account aliases and profile directories.',
      'For agy, assign a separate home and authMode: file to each additional account.',
      'See: aic help accounts-routing.'],
    examples: [['aic accounts', 'All agents'], ['aic accounts codex', 'One agent']],
    related: ['shell', 'quota', 'run', 'accounts-routing'],
    keywords: ['account', 'profile', 'login', 'alias', 'home', '계정', '프로필']
  },
  shell: {
    group: 'config',
    details: [
      'List available aliases with aic accounts <agent>. The adapter must define an account environment.',
      'Opens PowerShell on Windows or $SHELL (falling back to /bin/sh) on other platforms in the current terminal.',
      'Run the agent CLI inside the shell to change options, check status, or sign in again using that profile.',
      'The account environment applies to this shell and its child processes. Type exit to return.'
    ],
    examples: [
      ['aic shell codex worker-a', 'Open the Codex profile, then run codex --help inside the shell'],
      ['aic shell claude default', 'Open the default Claude Code profile'],
      ['aic shell agy worker-b', 'Open a shell in the configured account home']
    ],
    related: ['accounts', 'quota', 'accounts-routing'],
    keywords: ['account', 'profile', 'terminal', 'login', 'relogin', 'status', 'config', '계정', '재로그인']
  },
  quota: {
    group: 'config',
    details: ['Shows remaining 5-hour and weekly quota per account, plus running tasks and pending picks.',
      'Used by the router to pick the account with the most headroom.'],
    examples: [['aic quota codex', 'Codex accounts'], ['aic quota --json', 'All agents as JSON']],
    related: ['accounts', 'run', 'accounts-routing'],
    keywords: ['usage', 'limit', 'rate limit', 'remaining', 'budget', 'quota', '사용량', '쿼터', '한도']
  },
  gc: {
    group: 'setup',
    details: ['Finds active tasks whose worker process no longer exists and marks them lost.'],
    examples: [['aic gc', 'Clean up stale tasks']],
    related: ['ps', 'cancel'],
    keywords: ['cleanup', 'stale', 'lost', 'orphan', 'garbage', '정리']
  },
  init: {
    group: 'setup',
    details: ['Creates config.json, roles.json, and accounts.json in the data directory (default ~/.agents/.ai-companion).',
      'Existing files are kept unless --force is given.'],
    examples: [['aic init', 'Create default config'], ['aic init --force', 'Overwrite existing config with defaults']],
    related: ['roles', 'accounts', 'config'],
    keywords: ['setup', 'install', 'configure', 'initialize', 'reset', '설정', '초기화', '설치']
  },
  help: {
    group: 'setup',
    details: [
      'aic help                 Overview, command list, topics, and common tasks.',
      'aic help <command>       Options with descriptions, examples, and related commands.',
      'aic help <topic>         Concept guide (aic help topics lists them).',
      'aic help <keywords...>   Search commands, options, and topics (English or Korean keywords).',
      'aic help all             Everything in one output (ideal for AI agents to read once).',
      'aic help --json [name]   Structured help data.'
    ],
    options: { json: 'Print help data as JSON.' },
    examples: [['aic help run', 'Run options'], ['aic help account', 'Search for account-related features'],
      ['aic help workflows', 'Common recipes'], ['aic help all', 'Full reference']],
    related: [],
    keywords: ['help', 'usage', 'docs', 'manual', 'search', '도움말', '사용법']
  }
};

/** Concept guides. */
export const topics = {
  workflows: {
    summary: 'Recipes: "how do I ...?" mapped to commands.',
    keywords: ['how', 'recipe', 'example', 'cookbook', 'usage', 'quickstart', '예제', '방법', '사용 예'],
    body: [
      'Delegate one task and wait for the answer:',
      '  aic run -r explore -p "Explain how authentication works"',
      '',
      'Run tasks in parallel and collect results (orchestrator pattern):',
      '  aic run -d --json -r explore -p "Investigate A"  # -> taskId ID1',
      '  aic run -d --json -r hard -p "Review B"          # -> taskId ID2',
      '  aic watch ID1 ID2 --wake-on-alert --json            # returns on first finish/alert',
      '  aic result ID1                                      # read finished output',
      '  aic watch ID2 --wake-on-alert --json                # keep waiting on the rest',
      '',
      'Continue a task in the same agent session:',
      '  aic resume ID1',
      '',
      'Let an agent edit files:',
      '  aic run -a codex -m gpt-6.2-sol -e medium --write -p "Rename foo to bar across src/"',
      '',
      'Get structured JSON output:',
      '  aic run -r implement --doc report.md -p "..." && aic result ID --json',
      '',
      'Check what would run without running it:',
      '  aic run --dry-run --json -r implement -p "..."',
      '',
      'Find a task and inspect it:',
      '  aic ps --running ; aic show ID ; aic logs -f ID',
      '',
      'Stop a task:  aic cancel ID --reason "..."',
      'Pick accounts: aic quota codex ; aic run -r hard --pool a,b --exclude-orchestrator ...',
      'Monitor visually: aic top   (terminal)   |   aic ui   (browser)'
    ]
  },
  ai: {
    summary: 'Guide for AI agents/orchestrators calling aic.',
    keywords: ['agent', 'orchestrator', 'llm', 'automation', 'script', 'machine', 'json', 'ai', '오케스트레이터', '자동화'],
    body: [
      'Rules of thumb for automated callers:',
      '- Always add --json to run/resume/watch/ps/show/result and parse stdout; human messages go to stderr.',
      '- Use run -d (detach) for anything longer than a minute, then aic watch <ids> --wake-on-alert --json.',
      '- watch returns status "alert" on the first progress report or warnings; inspect alerts[] and call the same',
      '  watch command again - the cursor is saved, so no event is reported twice.',
      '- When one task finishes (status completed/failed), read it with aic result <id> and drop it from the watch list.',
      '- Check exit codes: see aic help exit-codes.',
      '- Discover capabilities first: aic roles, aic agents --json, aic quota <agent> --json.',
      '- Use --dry-run --json to validate options before starting expensive work.',
      '- Use --exclude-orchestrator so workers do not consume the account you are running on.',
      '- Prefer the MCP server when your host supports MCP: aic help mcp-tools.',
      '- Unsure which command does X? Run aic help <keyword> (e.g. aic help cancel, aic help account, aic help 결과).'
    ]
  },
  config: {
    summary: 'Data directory, config.json/roles.json/accounts.json, and option precedence.',
    keywords: ['configuration', 'settings', 'file', 'json', 'default', 'precedence', 'home', 'directory',
      'AI_COMPANION_HOME', '설정', '환경 변수', '경로'],
    body: [
      'Data directory: ~/.agents/.ai-companion (override with AI_COMPANION_HOME). Created by aic init.',
      '  config.json     watchdog, roleOrder, agents.<id>.{accounts, quotaCommand, ...}',
      '  roles.json      role presets (see aic help roles-config)',
      '  accounts.json   per-agent account aliases (see aic help accounts-routing)',
      '  adapters/       custom adapters (see aic help adapters)',
      '  tasks/<id>/     meta.json, events.jsonl, result.json, raw.log, prompts',
      '',
      'Precedence for each setting (first defined wins):',
      '  command-line option > role',
      'No fallback defaults exist for agent, model, effort, or sandbox; omitting any required value errors immediately.',
      'User files are merged over built-in defaults; set a role or account to null to remove it.',
      'Edit visually with aic ui (config editor) or by hand. Validate with aic roles / aic agents / aic run --dry-run.'
    ]
  },
  'roles-config': {
    summary: 'Defining role presets in roles.json.',
    keywords: ['role', 'preset', 'roles.json', 'instructions', 'quotaCost5h', 'noDelegation', '역할 설정', '재위임'],
    body: [
      'roles.json maps role names to presets. agent, model, effort, and sandbox are required to run without CLI overrides:',
      `  description, agent, model, effort (${VALID_EFFORTS.join('|')}), sandbox (${SANDBOX_MODES.join('|')}),`,
      '  instructions (text prepended to every prompt), quotaCost5h (estimated % of',
      '  5h quota, used for account routing), cwd, account, pool, exclude, excludeOrchestrator, noProtocol,',
      '  noDelegation (true forbids the ai-subagent skill).',
      'Built-in roles: explore, implement, create-test, verify-ui, hard, normal, light (aic roles shows current values).',
      'Use create-test (gpt-6-luna, max) to write new tests. Run existing tests directly.',
      'Example: { "explore": { "agent": "codex", "model": "gpt-6-luna", "effort": "xhigh", "sandbox": "read-only" } }'
    ]
  },
  'accounts-routing': {
    summary: 'Multiple accounts per agent and quota-aware selection.',
    keywords: ['account', 'pool', 'exclude', 'orchestrator', 'quota', 'routing', 'multi-account', 'profile',
      '계정', '라우팅', '다중 계정'],
    body: [
      'accounts.json: { "codex": { "worker-a": "C:/profiles/codex-a", "worker-b": "C:/profiles/codex-b" } }',
      'Each alias points to the agent\'s home/profile directory (where it is logged in).',
      'For agents with multiAccount capability, aic picks the account with the most remaining quota.',
      '  --account <alias>          force one account',
      '  --pool a,b                 choose only among these',
      '  --exclude a,b              never use these',
      '  --exclude-orchestrator     skip the account the caller itself uses',
      '--account cannot be combined with the other three. Check with: aic accounts, aic quota <agent>,',
      'aic run --dry-run --json ... (shows the account that would be picked).'
    ]
  },
  sandbox: {
    summary: 'Sandbox modes and what agents may do.',
    keywords: ['sandbox', 'permission', 'write', 'danger', 'read-only', 'safety', 'edit files', '권한', '샌드박스', '수정'],
    body: [
      'read-only         agent may read files and run safe commands; no edits.',
      'workspace-write   agent may edit files inside the working directory (--write).',
      'danger            no sandbox; full system access (--danger). Use only when needed.',
      'Choose one of --sandbox, --write, --danger per run. Adapters may support only some modes (aic agents).'
    ]
  },
  reports: {
    summary: 'Final report format (YAML frontmatter status + markdown) and --doc saving.',
    keywords: ['report', 'status', 'frontmatter', 'doc', 'markdown', '보고서', '상태', '문서'],
    body: [
      'Workers receive assets/protocols/report-guide.md automatically (unless --no-protocol is set).',
      'Every final report starts with YAML frontmatter:',
      '  ---',
      `  status: ${REPORT_STATUSES.join(' | ')}`,
      '  summary: one-line summary',
      '  ---',
      'If status is missing/invalid and the adapter supports resume, aic asks once to repair it.',
      'Workers do not write --doc files directly; aic saves the final report to resultDoc automatically.'
    ]
  },
  adapters: {
    summary: 'Built-in agents and adding custom adapters.',
    keywords: ['adapter', 'plugin', 'custom', 'acp', 'cli', 'declarative', 'integration', 'new agent', '어댑터', '플러그인'],
    body: [
      `Built-in: ${BUILTIN_AGENTS}. Check installation with aic agents.`,
      'Custom adapters go in ~/.agents/.ai-companion/adapters/ (or $AI_COMPANION_HOME/adapters/):',
      '  <id>.json  type "cli": command, args (use {{prompt}}, {{sessionId}} in resumeArgs), outputFormat',
      '             text|json|ndjson, outputField, sessionIdField, promptViaStdin, sandboxModes',
      '  <id>.json  type "acp": command, args, resume - any Agent Client Protocol stdio agent',
      '  <id>.mjs   JavaScript plugin exporting an adapter object or factory (runs in-process; trust it)',
      'Test a new adapter: aic run -a <id> -m <model> -e none --sandbox read-only --no-protocol -p "ping". Full examples are in README.md.'
    ]
  },
  'mcp-tools': {
    summary: 'MCP server tools and client registration.',
    keywords: ['mcp', 'tools', 'run_task', 'wait_events', 'get_result', 'codex', 'claude', 'integration', '연동'],
    body: [
      'Register in an MCP client (Codex ~/.codex/config.toml example):',
      '  [mcp_servers.ai_companion]',
      '  command = "node"',
      '  args = ["<abs path>/bin/ai-companion.mjs", "mcp"]',
      '  tool_timeout_sec = 3600',
      'Tools (CLI equivalent):',
      '  run_task      aic run -d          resume_task   aic resume -d',
      '  wait_events   aic watch --wake-on-alert (seconds instead of ms)',
      '  list_tasks    aic ps              get_task      aic show',
      '  get_result    aic result          cancel_task   aic cancel',
      '  list_roles    aic roles           list_agents   aic agents        get_quota  aic quota',
      'Typical loop: list_roles -> run_task (parallel) -> wait_events(taskIds) -> get_result -> repeat wait_events.'
    ]
  },
  events: {
    summary: 'Task statuses, event types, and watchdog warnings.',
    keywords: ['event', 'status', 'warning', 'watchdog', 'progress', 'alert', 'lost', 'inactivity', '이벤트', '경고', '상태'],
    body: [
      `Task statuses: ${STATUSES}. Terminal: completed, failed, cancelled, lost.`,
      'lost = the worker process disappeared (detected by watch, gc, or monitors).',
      'Event types: task.started, task.resumed, agent.selected, session.bound, progress.report, activity,',
      '  tool.start, tool.end, warning, task.completed, task.failed, task.cancelled.',
      'Progress reports: workers write "[진행 n/N] ..." or "[progress n/N] ..." lines (injected protocol).',
      `Warnings: ${Object.values(WARNING_TYPES).join(', ')}.`,
      'Watchdog defaults (config.json watchdog): inactivity 4m, first report 4m, no report 10m, repeat 10m.',
      'Watch alert kinds: initial_report, warning, silence_timeout.'
    ]
  },
  'exit-codes': {
    summary: 'Process exit codes.',
    keywords: ['exit', 'code', 'return', 'error', 'status code', '종료 코드', '오류'],
    body: [
      'run (blocking) / resume (blocking): the agent\'s exit code; 0 on success, non-zero on failure.',
      'run -d / resume -d: 0 once the worker has started.',
      'watch: exit code of the task that triggered the return (0 if completed, 1 if failed without a code);',
      '       0 for alert, timeout, and aborted reports - check "status" in the JSON.',
      '130 / 143: interrupted by SIGINT (Ctrl+C) / SIGTERM.',
      'Usage or configuration errors print "ai-companion: <message>" to stderr with a non-zero code.'
    ]
  },
  env: {
    summary: 'Environment variables.',
    keywords: ['environment', 'variable', 'env', 'AI_COMPANION_HOME', 'NO_COLOR', '환경 변수'],
    body: [
      'AI_COMPANION_HOME   data directory (default ~/.agents/.ai-companion).',
      'NO_COLOR            disable colored output.'
    ]
  }
};

const commandNames = () => Object.keys(commands).filter(name => !name.startsWith('__'));
const flagsOf = command => [...commands[command][1].split(' ').filter(Boolean), 'help', 'version'];
const optionLabel = name => {
  const [short, value] = optionSpecs[name];
  const aliases = name === 'follow' ? '-f, -F' : short ? `-${short}` : '';
  return `${aliases ? `${aliases}, ` : '    '}--${name}${value ? ` <${value}>` : ''}`;
};
const optionText = (command, name) => commandDocs[command]?.options?.[name] ?? optionDocs[name] ?? '';
const usageLine = command => `aic ${command}${commands[command][0] ? ` ${commands[command][0]}` : ''} [options]`;
const aliasesFor = command => [...commandAliases].filter(([, target]) => target === command).map(([alias]) => alias);

function columns(rows, indent = '  ', gap = 2) {
  const widthOf = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `${indent}${left.padEnd(widthOf + gap)}${right}`.trimEnd());
}

function renderOverview() {
  const lines = ['aic (ai-companion) - delegate prompts to coding agents (Codex, Claude Code, Antigravity, ACP agents),',
    'run them in the foreground or background, watch progress, and collect results via CLI, TUI, web UI, or MCP.', '',
    'Usage: aic <command> [options]', ''];
  for (const [group, title] of groups) {
    lines.push(`${title}:`);
    lines.push(...columns(commandNames().filter(name => commandDocs[name]?.group === group)
      .map(name => [[name, commands[name][0]].filter(Boolean).join(' '), commands[name][2]])));
    lines.push('');
  }
  lines.push('Common tasks:', ...columns([
    ['Delegate and wait', 'aic run -r <role> -p "prompt"'],
    ['Delegate in background', 'aic run -d --json -r <role> -p "prompt"'],
    ['Wait for background tasks', 'aic watch <id...> --wake-on-alert --json'],
    ['Read the answer', 'aic result <id>'],
    ['Continue a task', 'aic resume <id>'],
    ['See what is running', 'aic ps --running   |   aic top   |   aic ui'],
    ['Stop a task', 'aic cancel <id>'],
    ['Discover roles/agents', 'aic roles   |   aic agents   |   aic quota <agent>']
  ]), '');
  lines.push('Topics (aic help <topic>):', ...columns(Object.entries(topics).map(([name, topic]) => [name, topic.summary])), '');
  lines.push('Finding help:',
    '  aic help <command>        options, examples, related commands   (or aic <command> --help)',
    '  aic help <keywords...>    search everything, e.g. aic help account pool, aic help 취소',
    '  aic help all              full reference in one output (recommended for AI agents)',
    '  aic help --json [name]    structured help data', '',
    `Aliases: ${[...commandAliases].map(([alias, target]) => `${alias} -> ${target}`).join(', ')}`,
    'Global options: -h, --help   -v, --version');
  return lines.join('\n');
}

function renderCommand(command) {
  const doc = commandDocs[command] ?? {};
  const lines = [`Usage: ${usageLine(command)}`, '', commands[command][2]];
  const aliases = aliasesFor(command);
  if (aliases.length) lines.push(`Aliases: ${aliases.join(', ')}`);
  if (doc.details?.length) lines.push('', ...doc.details);
  lines.push('', 'Options:', ...columns(flagsOf(command).map(name => [optionLabel(name), optionText(command, name)])));
  if (doc.examples?.length) {
    lines.push('', 'Examples:');
    for (const [example, description] of doc.examples) lines.push(`  ${example}`, `      ${description}`);
  }
  const related = doc.related?.map(name => `aic help ${name}`) ?? [];
  const relatedTopics = Object.entries(topics).filter(([, topic]) => topic.body.some(line => line.includes(`aic ${command}`)))
    .map(([name]) => `aic help ${name}`).slice(0, 3);
  const seeAlso = [...new Set([...related, ...relatedTopics])];
  if (seeAlso.length) lines.push('', `See also: ${seeAlso.join(', ')}`);
  return lines.join('\n');
}

function renderTopic(name) {
  const topic = topics[name];
  return [`${name} - ${topic.summary}`, '', ...topic.body].join('\n');
}

function renderTopicList() {
  return ['Topics (aic help <topic>):', ...columns(Object.entries(topics).map(([name, topic]) => [name, topic.summary]))].join('\n');
}

function renderAll() {
  const rule = '='.repeat(78);
  return [renderOverview(),
    ...commandNames().map(name => `${rule}\nCOMMAND: ${name}\n${rule}\n${renderCommand(name)}`),
    ...Object.keys(topics).map(name => `${rule}\nTOPIC: ${name}\n${rule}\n${renderTopic(name)}`)].join('\n\n');
}

const normalize = text => String(text).toLowerCase();

/** Search commands, options, and topics. Returns hits sorted by relevance. */
export function searchHelp(query) {
  const terms = normalize(query).split(/[\s,]+/).map(term => term.replace(/^-+/, '')).filter(Boolean);
  if (!terms.length) return [];
  const score = (fields) => {
    let total = 0;
    for (const term of terms) {
      let best = 0;
      for (const [text, weight] of fields) {
        const value = normalize(text);
        if (value === term) best = Math.max(best, weight * 3);
        else if (value.split(/[^\p{L}\p{N}_-]+/u).includes(term)) best = Math.max(best, weight * 2);
        else if (value.includes(term)) best = Math.max(best, weight);
      }
      if (!best) return 0;
      total += best;
    }
    return total;
  };
  const hits = [];
  for (const name of commandNames()) {
    const doc = commandDocs[name] ?? {};
    const value = score([[name, 6], ...aliasesFor(name).map(alias => [alias, 5]), ...(doc.keywords ?? []).map(k => [k, 4]),
      [commands[name][2], 3], ...(doc.details ?? []).map(d => [d, 1]), ...(doc.examples ?? []).flat().map(e => [e, 1])]);
    if (value) hits.push({ kind: 'command', name, score: value + 1, summary: commands[name][2], see: `aic help ${name}` });
    for (const option of flagsOf(name)) {
      if (option === 'help' || option === 'version') continue;
      const optionValue = score([[option, 5], [optionText(name, option), 2]]);
      if (optionValue) hits.push({ kind: 'option', name: `${name} --${option}`, score: optionValue,
        summary: optionText(name, option), see: `aic help ${name}` });
    }
  }
  for (const [name, topic] of Object.entries(topics)) {
    const value = score([[name, 6], ...topic.keywords.map(k => [k, 4]), [topic.summary, 3], ...topic.body.map(b => [b, 1])]);
    if (value) hits.push({ kind: 'topic', name, score: value + 1, summary: topic.summary, see: `aic help ${name}` });
  }
  return hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function renderSearch(query) {
  const hits = searchHelp(query);
  if (!hits.length) {
    const guess = closest(normalize(query), [...commandNames(), ...Object.keys(topics)]);
    return [`No help entries match '${query}'.`,
      ...(guess ? [`Did you mean: aic help ${guess}`] : []),
      '', 'Try a different keyword, or browse:',
      '  aic help             overview and command list', '  aic help all         full reference', '', renderTopicList()].join('\n');
  }
  const top = hits.slice(0, 15);
  const lines = [`Help entries matching '${query}':`, ''];
  for (const kind of ['command', 'topic', 'option']) {
    const items = top.filter(hit => hit.kind === kind);
    if (!items.length) continue;
    lines.push(`${kind[0].toUpperCase()}${kind.slice(1)}s:`);
    lines.push(...columns(items.map(hit => [hit.name, `${hit.summary}  -> ${hit.see}`])), '');
  }
  if (hits.length > top.length) lines.push(`(${hits.length - top.length} more; refine the keywords)`);
  return lines.join('\n').trimEnd();
}

function commandData(name) {
  const doc = commandDocs[name] ?? {};
  return {
    name, usage: usageLine(name), summary: commands[name][2], aliases: aliasesFor(name), details: doc.details ?? [],
    options: flagsOf(name).map(option => ({ name: `--${option}`, short: optionSpecs[option][0] ? `-${optionSpecs[option][0]}` : null,
      value: optionSpecs[option][1] ?? null, description: optionText(name, option) })),
    examples: (doc.examples ?? []).map(([command, description]) => ({ command, description })),
    related: doc.related ?? [], keywords: doc.keywords ?? []
  };
}

/** Structured help data for `aic help --json`. */
export function helpData(query) {
  const text = (Array.isArray(query) ? query.join(' ') : query ?? '').trim();
  const lower = text.toLowerCase();
  if (!text || lower === 'all') {
    return { usage: 'aic <command> [options]', commands: commandNames().map(commandData),
      topics: Object.entries(topics).map(([name, topic]) => ({ name, ...topic })),
      aliases: Object.fromEntries(commandAliases) };
  }
  if (lower === 'topics') {
    return { topics: Object.entries(topics).map(([name, topic]) => ({ name, ...topic })) };
  }
  const command = canonicalCommand(lower);
  if (commandNames().includes(command)) return { command: commandData(command) };
  if (Object.hasOwn(topics, lower)) return { topic: { name: lower, ...topics[lower] } };
  return { query: text, matches: searchHelp(text).map(({ score, ...hit }) => hit) };
}

/**
 * Render help text.
 * @param {string|string[]} [query] - command, topic, 'all', 'topics', or search keywords
 */
export function renderHelp(query) {
  const text = (Array.isArray(query) ? query.join(' ') : query ?? '').trim();
  if (!text) return renderOverview();
  const lower = text.toLowerCase();
  if (lower === 'all') return renderAll();
  if (lower === 'topics') return renderTopicList();
  const command = canonicalCommand(lower);
  if (commandNames().includes(command)) return renderCommand(command);
  if (Object.hasOwn(topics, lower)) return renderTopic(lower);
  return renderSearch(text);
}
