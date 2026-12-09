import { styleText, stripVTControlCharacters } from 'node:util';
import { accountHomeFor } from '../core/account-router.mjs';
import { canonicalCommand, commands, optionSpecs } from './args.mjs';

const segmenter = new Intl.Segmenter();
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;
const zeroWidth = /^[\p{Mark}\p{Format}]+$/u;
const singleLine = value => stripVTControlCharacters(String(value ?? '-')).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');

function width(text) {
  let columns = 0;
  for (const { segment } of segmenter.segment(stripVTControlCharacters(text))) {
    if (!zeroWidth.test(segment)) columns += wide.test(segment) ? 2 : 1;
  }
  return columns;
}

function color(style, text, stream = process.stdout) {
  return stream.isTTY && !Object.hasOwn(process.env, 'NO_COLOR')
    ? styleText(style, text, { stream }) : text;
}

function table(headers, rows) {
  const lengths = headers.map(width);
  for (const row of rows) row.forEach((cell, index) => { lengths[index] = Math.max(lengths[index], width(cell)); });
  return [headers.map(header => color('bold', header)), ...rows].map(row => row.map((cell, index) =>
    index === row.length - 1 ? cell : cell + ' '.repeat(lengths[index] - width(cell) + 2)
  ).join('')).join('\n');
}

const statusStyles = new Map([
  ['running', 'cyan'], ['completed', 'green'], ['failed', 'red'], ['lost', 'red'], ['cancelled', 'yellow']
]);

export function formatElapsed(ms) {
  if (!Number.isFinite(ms)) return '-';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds / 3600) % 24}h`;
}

export function renderTaskTable(tasks, now = Date.now()) {
  if (!tasks.length) return 'No tasks.';
  return table(['TASK ID', 'STATUS', 'AGENT', 'ROLE', 'ELAPSED', 'CWD'], tasks.map(task => {
    const started = Date.parse(task.startedAt ?? task.createdAt);
    const ended = task.completedAt ? Date.parse(task.completedAt) : Number(now);
    const status = singleLine(task.status);
    return [singleLine(task.taskId), color(statusStyles.get(status) ?? 'dim', status), singleLine(task.agent),
      singleLine(task.role), formatElapsed(ended - started), singleLine(task.cwd)];
  }));
}

export function renderTaskDetail(task, events = [], result) {
  const details = Object.entries({
    Task: task.taskId, Status: task.status, Run: task.runCount, Agent: task.agent, Role: task.role,
    Model: task.model, Effort: task.effort, Sandbox: task.sandbox, Account: task.account,
    Session: task.agentSessionId, Owner: task.owner, CWD: task.cwd, Schema: task.schemaPath ?? task.schema,
    PID: task.pid, Created: task.createdAt, Started: task.startedAt, Completed: task.completedAt,
    'Exit code': task.exitCode, 'Last warning': task.lastWarning, Error: task.errorMessage
  }).map(([name, value]) => `${name}: ${singleLine(value)}`);
  if (events.length) details.push('', 'Recent events', ...events.map(event => renderEventLine(event)));
  if (result) details.push('', 'Result', renderResultOutput(result));
  return details.join('\n');
}

export function renderEventLine(event, stream = process.stdout) {
  const label = singleLine(event.type);
  const detail = event.text ?? event.message ?? event.label ?? event.reason ?? event.summary ?? event.tool
    ?? event.warningType ?? event.sessionId ?? event.phase;
  const prefix = [event.timestamp, event.taskId, event.run == null ? null : `#${event.run}`]
    .filter(Boolean).map(singleLine).join(' ');
  return [prefix, color(event.type === 'warning' ? 'yellow' : 'cyan', label, stream),
    detail == null ? '' : singleLine(detail)].filter(Boolean).join(' ');
}

export function renderResultOutput(result, { raw = false } = {}) {
  if (!result) return '';
  if (!raw && result.structuredOutput != null) return JSON.stringify(result.structuredOutput, null, 2);
  return result.rawOutput ?? '';
}

export function renderRolesTable(roles) {
  if (!roles.length) return 'No roles configured.';
  return table(['ROLE', 'AGENT', 'MODEL', 'EFFORT', 'SANDBOX', 'SCHEMA', 'DESCRIPTION'], roles.map(role =>
    [role.name, role.agent, role.model, role.effort, role.sandbox, role.schema, role.description].map(singleLine)));
}

export function renderAgentsTable(agents) {
  return table(['AGENT', 'NAME', 'KIND', 'AVAILABLE', 'CAPABILITIES', 'DETAIL'], agents.map(agent => {
    const caps = agent.capabilities;
    const enabled = ['streaming', 'resume', 'multiAccount', 'quotaAware'].filter(key => caps?.[key]);
    if (caps?.structuredOutput) enabled.push(caps.structuredOutput);
    return [agent.id, agent.displayName, agent.kind, agent.available ? 'yes' : 'no', enabled.join(', '),
      agent.available ? agent.version : agent.reason].map(singleLine);
  }));
}

export function renderAccountsTable(accountsByAgent) {
  const rows = Object.entries(accountsByAgent).flatMap(([agent, accounts]) => Object.entries(accounts)
    .map(([alias, account]) => [agent, alias, accountHomeFor(account)].map(singleLine)));
  return rows.length ? table(['AGENT', 'ACCOUNT', 'HOME'], rows) : 'No accounts configured.';
}

export function renderQuotaReport(summaries) {
  const percent = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '-';
  return summaries.map(({ agentId, accounts, warnings }) => {
    const rows = accounts.map(item => [item.account, item.source, percent(item.fiveHourRemaining),
      percent(item.weeklyRemaining), item.runningTasks, item.pendingPicks].map(singleLine));
    return [singleLine(agentId), rows.length
      ? table(['ACCOUNT', 'SOURCE', '5H LEFT', 'WEEKLY LEFT', 'RUNNING', 'PENDING'], rows)
      : 'No accounts available.', ...warnings.map(warning => `Warning: ${singleLine(warning.reason ?? warning.type)}`)].join('\n');
  }).join('\n\n');
}

export function renderHelp(command) {
  if (!command) {
    const rows = Object.entries(commands).filter(([name]) => name !== '__worker')
      .map(([name, [args, , description]]) => [[name, args].filter(Boolean).join(' '), description]);
    return ['Usage: aic <command> [options]', '', table(['COMMAND', 'DESCRIPTION'], rows), '',
      'Aliases: task → run, ls / status → ps', 'Options: -h, --help   -v, --version',
      'Run aic help <command> for command options.'].join('\n');
  }
  command = canonicalCommand(command);
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command '${command}'. See aic --help.`);
  const [args, flags, description] = commands[command];
  const options = [...flags.split(' ').filter(Boolean), 'help', 'version'].map(name => {
    const [short, value] = optionSpecs[name];
    const aliases = name === 'follow' ? '-f, -F' : short ? `-${short}` : '';
    return `  ${aliases ? `${aliases}, ` : ''}--${name}${value ? ` <${value}>` : ''}`;
  });
  return [`Usage: aic ${command}${args ? ` ${args}` : ''} [options]`, description, '', ...options].join('\n');
}
