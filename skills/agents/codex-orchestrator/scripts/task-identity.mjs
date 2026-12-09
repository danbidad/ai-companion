import { companionOption } from './cli-options.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

// Match the plugin's workspace state layout without loading or modifying it.
export function resolveWorkspaceRoot(cwd) {
  const git = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
  return git.status === 0 ? git.stdout.trim() : cwd;
}

export function resolveWorkspaceStateDir(dataDir, cwd) {
  const root = resolveWorkspaceRoot(cwd);
  let canonical = root;
  try { canonical = fs.realpathSync.native(root); } catch { /* Same fallback as the plugin. */ }
  const slug = (path.basename(root) || 'workspace').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(dataDir, 'state', `${slug}-${hash}`);
}

export function readWorkspaceJobs(dataDir, cwd) { return readWorkspaceJobsFromDir(resolveWorkspaceStateDir(dataDir, cwd)); }
export function readWorkspaceJobsFromDir(dir) {
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return (state.jobs ?? []).map(job => {
    let stored;
    try { stored = JSON.parse(fs.readFileSync(path.join(dir, 'jobs', `${path.basename(job.id)}.json`), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { ...job, ...stored, id: job.id, createdAt: job.createdAt ?? stored?.createdAt };
  });
}

export function resolveTaskReference(args, dataDir, cwd, sessionId = "") {
  let slot;
  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const option = companionOption(args[0], token);
      if (args[0] === 'task' && option?.name === 'resume') {
        slot = { index: token.includes('=') ? i : i + 1, inline: token.includes('=') };
        break;
      }
      if (option?.takesValue && !option.inline) i++;
    } else if (args[0] !== 'task') { slot = { index: i, inline: false }; break; }
  }
  if (!slot) {
    if (args[0] === 'status' && args.some(arg => arg === '--wait' || arg === '--wait=true')) throw new Error('status --wait requires a taskId.');
    if (!['result', 'cancel'].includes(args[0])) return null;
    const jobs = readWorkspaceJobs(dataDir, cwd).filter(job => !sessionId || job.sessionId === sessionId);
    const eligible = jobs.filter(job => args[0] === 'cancel' ? job.status === 'running' : ['completed', 'failed', 'cancelled'].includes(job.status));
    eligible.sort((a, b) => String(b.createdAt ?? b.updatedAt ?? '').localeCompare(String(a.createdAt ?? a.updatedAt ?? '')));
    if (args[0] === 'cancel' && eligible.length !== 1) throw new Error('cancel without taskId requires exactly one running job.');
    const threadId = eligible[0]?.threadId ?? eligible[0]?.targetThreadId;
    if (!threadId) throw new Error('No taskId is available for this job. Before task creation, terminate the wrapper process.');
    args.splice(1, 0, threadId);
    return resolveTaskReference(args, dataDir, cwd, sessionId);
  }
  const id = slot.inline ? args[slot.index].slice('--resume='.length) : args[slot.index];
  const jobs = readWorkspaceJobs(dataDir, cwd);
  const matches = jobs.filter(job => (job.threadId ?? job.targetThreadId) === id);
  if (!matches.length) throw new Error(`No task found for taskId ${id} in this account and workspace.`);
  const eligible = args[0] === 'cancel' ? matches.filter(job => job.status === 'running') : matches;
  if (!eligible.length) throw new Error(`No running job found for taskId ${id} in this account and workspace.`);
  eligible.sort((a, b) => String(b.createdAt ?? b.startedAt ?? b.updatedAt ?? '').localeCompare(String(a.createdAt ?? a.startedAt ?? a.updatedAt ?? '')) || String(b.id).localeCompare(String(a.id)));
  const job = eligible[0];
  args[slot.index] = slot.inline ? `--resume=${job.id}` : job.id;
  return { taskId: id };
}

export function taskCommands(identity, threadId, resumeOptions = []) {
  const id = threadId;
  if (!id) return null;
  const base = [process.execPath, identity.wrapper];
  const common = ['--account', identity.account, '--cwd', identity.cwd, '--json'];
  return {
    ...Object.fromEntries(['status', 'result', 'cancel'].map(command => [command, [...base, command, id, ...common]])),
    resume: [...base, 'task', '--resume', id, ...common, ...resumeOptions]
  };
}
