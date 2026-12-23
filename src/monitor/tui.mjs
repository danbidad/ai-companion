import { stripVTControlCharacters } from 'node:util';
import { APP_NAME, TASK_STATUS } from '../contracts.mjs';
import { cutoffMsForDays } from '../core/store.mjs';
import { createServices, hasWarning, isFailed, isRunning, readEventChanges, readOptional, resultForRun, taskIdOf } from './data.mjs';

const STATUS_ICON = {
  [TASK_STATUS.STARTING]: '◌',
  [TASK_STATUS.RUNNING]: '●',
  [TASK_STATUS.COMPLETED]: '✓',
  [TASK_STATUS.FAILED]: '✗',
  [TASK_STATUS.CANCELLED]: '⊘',
  [TASK_STATUS.LOST]: '✗'
};
const FILTERS = ['all', 'running', 'failed'];
const tasksInRange = (tasks, days, now) => {
  const cutoff = cutoffMsForDays(days, now);
  return cutoff === null ? tasks : tasks.filter(task =>
    isRunning(task) || Date.parse(task.updatedAt ?? task.createdAt ?? '') >= cutoff);
};
const visibleTasks = (tasks, filter) => tasks.filter(task =>
  filter === 'all' || (filter === 'running' ? isRunning(task) : isFailed(task)));
const clean = value => stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\p{Cf}]/gu, ' ');

function fit(value, width) {
  let line = '';
  for (const char of clean(value)) {
    const cells = /[\p{Mark}]/u.test(char) ? 0 : /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60\p{Extended_Pictographic}]/u.test(char) ? 2 : 1;
    if (cells > width) break;
    line += char;
    width -= cells;
  }
  return line;
}

function elapsed(task, now) {
  const start = Date.parse(task.startedAt ?? task.runs?.at(-1)?.startedAt ?? task.createdAt);
  if (!Number.isFinite(start)) return '—';
  const end = Date.parse(task.completedAt) || (typeof now === 'string' ? Date.parse(now) : Number(now));
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

function taskLine(task, selected, now, width) {
  const id = String(taskIdOf(task) ?? '—');
  const shortId = id.length > 12 ? `${id.slice(0, 5)}…${id.slice(-6)}` : id;
  const status = STATUS_ICON[task.status] ?? '?';
  const progress = task.progress
    ? `[진행 ${task.progress.current}/${task.progress.total}] ${task.progress.label || task.lastMessage || ''}`
    : task.lastMessage;
  const prefix = `${selected ? '▸' : ' '} ${status}${hasWarning(task) ? ' ⚠' : ''} ${shortId} ${task.status}`;
  const metadata = [task.agent, task.role, task.account, task.model, task.phase].map(value => value || '—').join(' / ');
  const duration = elapsed(task, now);
  if (width < 96) return [`${prefix}  ${duration}`, `    ${metadata}`, ...(progress ? [`    ${progress}`] : [])];
  const line = `${prefix}  ${metadata}  ${duration}`;
  if (!progress) return [line];
  const report = `${line}  ${progress}`;
  return fit(report, width).length < clean(report).length ? [line, `    ${progress}`] : [report];
}

export function renderTuiFrame({
  tasks = [], selectedIndex = 0, events = [], result, filter = 'all', days = 2, showDetail = false,
  width = 120, height = 30, now = Date.now()
} = {}) {
  const scoped = tasksInRange(tasks, days, now);
  const filtered = visibleTasks(scoped, filter);
  const index = Math.max(0, Math.min(selectedIndex, filtered.length - 1));
  const selected = filtered[index];
  const counts = [
    `실행 중 ${scoped.filter(isRunning).length}`,
    `완료 ${scoped.filter(task => task.status === TASK_STATUS.COMPLETED).length}`,
    `실패 ${scoped.filter(isFailed).length}`,
    `경고 ${scoped.filter(hasWarning).length}`
  ];
  const lines = [
    `${APP_NAME} top [${days === null ? 'all' : `${days}d`}]  |  ${counts.join('  ')}  |  필터 ${filter}`,
    '↑/↓ j/k 이동  Enter 로그/결과  d 기간  f 필터  c 취소  r 새로고침  q 종료',
    ''
  ];
  const listHeight = Math.max(1, Math.floor((height - 5) / 2));
  if (!selected) {
    lines.push('표시할 태스크가 없습니다.');
  } else {
    const rows = filtered.map((task, row) => taskLine(task, row === index, now, width));
    let first = index;
    let used = rows[first].length;
    while (first > 0 && used + rows[first - 1].length <= listHeight) used += rows[--first].length;
    for (const row of rows.slice(first)) {
      if (lines.length > 3 && lines.length + row.length > 3 + listHeight) break;
      lines.push(...row.slice(0, listHeight));
    }
    lines.push('', `${showDetail ? 'Result' : 'Events'}  ${taskIdOf(selected)}  (${index + 1}/${filtered.length})`);
    if (showDetail) {
      const preview = result?.rawOutput ?? '';
      lines.push(...(preview ? preview.split(/\r?\n/) : ['결과가 아직 없습니다.']));
    } else {
      const remaining = Math.max(0, height - lines.length);
      const recent = remaining ? events.slice(-remaining) : [];
      lines.push(...recent.map(event =>
        `${event.timestamp ?? '—'}  ${event.type ?? '—'}  ${event.message ?? event.text ?? event.label ?? event.summary ?? event.reason ?? event.errorMessage ?? ([event.tool, event.toolCallId].filter(Boolean).join(' ') || '')}`));
      if (events.length === 0) lines.push('이벤트가 아직 없습니다.');
    }
  }
  return lines.slice(0, height).map(line => fit(line, width)).join('\n');
}

export async function startTui({
  homeDir, store, cancelTask, refreshMs = 1000, stdin = process.stdin, stdout = process.stdout
} = {}) {
  const services = createServices({ homeDir, store, cancelTask });
  const options = { homeDir: await services.home() };
  const taskStore = await services.store();
  const interactive = stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === 'function';
  let tasks = [];
  let selectedIndex = 0;
  let selectedId;
  let filter = 'all';
  let days = 2;
  let showDetail = false;
  let confirmation;
  let notice = '';
  let stopped = false;
  let cancelling = false;
  let refreshing = false;
  let queued = false;
  let timeline;

  async function refresh() {
    tasks = await taskStore.listTasks(options);
    const range = days;
    const now = Date.now();
    const filtered = visibleTasks(tasksInRange(tasks, range, now), filter);
    const previous = filtered.findIndex(task => taskIdOf(task) === selectedId);
    selectedIndex = previous >= 0 ? previous : Math.max(0, Math.min(selectedIndex, filtered.length - 1));
    const selected = filtered[selectedIndex];
    selectedId = selected ? taskIdOf(selected) : undefined;
    const id = selectedId;
    const detail = showDetail;
    if (id && !detail) {
      const previous = timeline?.id === id ? timeline : undefined;
      const change = await readEventChanges(taskStore, id, options.homeDir, previous?.cursor);
      const events = change.reset ? [] : previous?.events ?? [];
      timeline = { id, cursor: change.cursor, events: events.concat(change.events).slice(-100) };
    }
    const result = id && detail ? await readOptional((taskId, opts) => taskStore.readResult(taskId, opts), id, options) : null;
    if (stopped || id !== selectedId || detail !== showDetail || range !== days) return;
    const width = stdout.columns || 120;
    const height = stdout.rows || 30;
    const footer = confirmation ? `태스크 ${confirmation} 취소? (y/N)` : notice;
    const frame = renderTuiFrame({ tasks, selectedIndex, events: timeline?.id === id ? timeline?.events : [],
      result: resultForRun(selected, result), filter, days: range, now, showDetail, width,
      height: Math.max(1, height - (footer ? 1 : 0)) });
    const output = footer ? `${frame}\n${fit(footer, width)}` : frame;
    stdout.write(interactive ? `\x1b[H\x1b[2J${output.replaceAll('\n', '\r\n')}` : `${output}\n`);
  }

  if (!interactive) return refresh();

  function requestRefresh() {
    if (stopped) return;
    if (refreshing) {
      queued = true;
      return;
    }
    refreshing = true;
    refresh().catch(error => {
      if (!stopped) stdout.write(`\x1b[H\x1b[2J${fit(error.message, stdout.columns || 120)}`);
    }).finally(() => {
      refreshing = false;
      if (queued) {
        queued = false;
        requestRefresh();
      }
    });
  }

  return new Promise((resolve, reject) => {
    const raw = Boolean(stdin.isRaw);
    const flowing = stdin.readableFlowing;
    let timer;
    let pendingInput = '';
    function finish(error) {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stdin.off('data', onInput);
      stdin.off('end', finish);
      stdin.off('error', finish);
      stdout.off('resize', requestRefresh);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      stdin.setRawMode(raw);
      if (!flowing) stdin.pause();
      stdout.write('\x1b[?25h\x1b[?1049l');
      if (error instanceof Error) reject(error);
      else resolve();
    }

    function onKey(key) {
      if (key === 'q' || key === '\x03') return finish();
      if (confirmation) {
        const id = confirmation;
        confirmation = undefined;
        if (key === 'y' || key === 'Y') {
          cancelling = true;
          Promise.resolve(services.cancel(id, 'Cancelled from TUI')).then(outcome => {
            const status = outcome?.task?.status ?? outcome?.status;
            const cancelled = outcome?.cancelled ?? (status ? status === TASK_STATUS.CANCELLED : outcome !== false);
            notice = cancelled ? '취소 요청을 보냈습니다.' : '태스크를 취소할 수 없습니다.';
          }, error => {
            notice = error.message;
          }).finally(() => {
            cancelling = false;
            requestRefresh();
          });
        }
      } else if (key === 'f') {
        filter = FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length];
        selectedIndex = 0;
        selectedId = undefined;
      } else if (key === 'd') {
        days = days === null ? 2 : null;
      } else if (key === '\r' || key === '\n') {
        showDetail = !showDetail;
      } else if (key === 'c' && !cancelling) {
        if (isRunning(tasks.find(task => taskIdOf(task) === selectedId))) confirmation = selectedId;
      } else if (['j', 'k', '\x1b[B', '\x1b[A'].includes(key)) {
        const filtered = visibleTasks(tasksInRange(tasks, days), filter);
        const step = key === 'j' || key === '\x1b[B' ? 1 : -1;
        selectedIndex = Math.max(0, Math.min(selectedIndex + step, filtered.length - 1));
        selectedId = filtered[selectedIndex] ? taskIdOf(filtered[selectedIndex]) : undefined;
      } else if (key !== 'r') {
        return;
      }
      requestRefresh();
    }

    function onInput(chunk) {
      pendingInput += String(chunk);
      while (pendingInput && !stopped) {
        const escape = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(pendingInput);
        if (pendingInput === '\x1b' || (!escape && /^\x1b\[[0-?]*[ -/]*$/.test(pendingInput))) return;
        const key = escape?.[0] ?? (pendingInput.startsWith('\r\n') ? '\r\n' : pendingInput[0]);
        pendingInput = pendingInput.slice(key.length);
        onKey(key === '\r\n' ? '\r' : key);
      }
    }

    stdin.setRawMode(true);
    stdout.write('\x1b[?1049h\x1b[?25l');
    stdin.on('data', onInput);
    stdin.once('end', finish);
    stdin.once('error', finish);
    stdout.on('resize', requestRefresh);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    stdin.resume();
    timer = setInterval(requestRefresh, refreshMs);
    requestRefresh();
  });
}
