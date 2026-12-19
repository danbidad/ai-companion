import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { acquirePidLockSync } from '../../utils/lock.mjs';

export const ORIGINAL_HOME_ENV = 'AIC_AGY_ORIGINAL_HOME';

export function agyOriginalHome(env = process.env) {
  return env[ORIGINAL_HOME_ENV] || os.homedir();
}

export function fileAccountHome(account) {
  return ['file', 'isolated'].includes(account?.authMode) && account.home?.trim() ? path.resolve(account.home.trim()) : null;
}

function existingRealPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'ELOOP') throw error;
    return null;
  }
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function syncHomeLinks(original, root) {
  const warnings = [];
  const blocked = [];
  const protectedHome = existingRealPath(path.join(original, '.gemini')) ?? path.join(original, '.gemini');
  const sources = fs.readdirSync(original).filter(name => name.toLowerCase() !== '.gemini');
  const destinations = new Map(fs.readdirSync(root, { withFileTypes: true }).map(entry => [
    process.platform === 'win32' ? entry.name.toLowerCase() : entry.name, entry
  ]));
  for (const [key, entry] of destinations) {
    if (entry.name.toLowerCase() === '.gemini' || !entry.isSymbolicLink()) continue;
    const target = path.join(root, entry.name);
    try {
      if (existingRealPath(target)) continue;
      // unlink removes the link itself without following it.
      fs.unlinkSync(target);
      destinations.delete(key);
    } catch (error) {
      if (error.code === 'ENOENT') destinations.delete(key);
      else warnings.push({ name: entry.name, code: error.code ?? 'LINK_ERROR' });
    }
  }

  for (const name of sources) {
    const source = path.join(original, name);
    let operation;
    try {
      const resolved = existingRealPath(source);
      if (!resolved) continue;
      if (inside(resolved, root) || inside(root, resolved) || inside(protectedHome, resolved)) continue;
      const key = process.platform === 'win32' ? name.toLowerCase() : name;
      const entry = destinations.get(key);
      if (entry) {
        if (!entry.isSymbolicLink() || path.relative(resolved, existingRealPath(path.join(root, entry.name)) ?? root)) {
          warnings.push({ name, code: 'EEXIST' });
        }
        continue;
      }
      const stat = fs.statSync(resolved);
      if (stat.isDirectory() || stat.isFile()) {
        operation = { name, source, target: path.join(root, name) };
        fs.symlinkSync(source, operation.target, stat.isDirectory() ? 'dir' : 'file');
      }
    } catch (error) {
      if (operation && process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
        blocked.push(operation);
      } else {
        warnings.push({ name, code: error.code ?? 'LINK_ERROR' });
      }
    }
  }
  return { warnings, blocked };
}

export function prepareAgyHome(account) {
  const home = fileAccountHome(account);
  if (!home) return { warnings: [], blocked: [] };
  const original = fs.realpathSync.native(agyOriginalHome());
  fs.mkdirSync(home, { recursive: true });
  const root = fs.realpathSync.native(home);
  if (inside(root, original) || inside(path.join(original, '.gemini'), root)) {
    throw new TypeError('Choose a separate directory for the AGY account home.');
  }
  const localGemini = path.join(root, '.gemini');
  for (const directory of [localGemini, path.join(localGemini, 'antigravity-cli')]) {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) {
      throw new TypeError('The AGY account home must have its own profile directory: ' + directory);
    }
  }
  const release = acquirePidLockSync(path.join(localGemini, '.aic-home-links.lock'));
  if (!release) throw new Error('Timed out waiting for AGY home link synchronization.');
  try {
    return syncHomeLinks(original, root);
  } finally {
    release();
  }
}

export async function syncAgyHomeForShell(account, elevate = createWindowsLinksElevated) {
  const { warnings, blocked } = prepareAgyHome(account);
  if (!blocked.length) return warnings;
  let code = 'LINK_CREATE_FAILED';
  try {
    await elevate(blocked);
  } catch {
    code = 'LINK_ELEVATION_FAILED';
  }
  for (const { name, source, target } of blocked) {
    try {
      const resolved = existingRealPath(target);
      if (resolved && fs.lstatSync(target).isSymbolicLink() && resolved === existingRealPath(source)) continue;
    } catch {
      // Include the failed link in the shell status.
    }
    warnings.push({ name, code });
  }
  return warnings;
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

async function createWindowsLinksElevated(operations) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'aic-agy-links-'));
  const file = path.join(temporary, 'links.json');
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  try {
    const data = JSON.stringify(operations);
    fs.writeFileSync(file, data, { flag: 'wx' });
    const digest = createHash('sha256').update(data).digest('hex');
    const elevated = encodePowerShell(`
      $payload = [IO.File]::ReadAllBytes(${quote(file)})
      $sha = [Security.Cryptography.SHA256]::Create()
      $digest = [BitConverter]::ToString($sha.ComputeHash($payload)).Replace('-', '').ToLowerInvariant()
      if ($digest -ne '${digest}') { exit 1 }
      $links = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString($payload))
      foreach ($link in $links) {
        try {
          New-Item -Path $link.target -ItemType SymbolicLink -Target $link.source -ErrorAction Stop | Out-Null
        } catch { }
      }
    `);
    const launcher = encodePowerShell(`
      $ErrorActionPreference = 'Stop'
      $process = Start-Process -FilePath ${quote(powershell)} -Verb RunAs -WindowStyle Hidden -Wait -PassThru `
        + `-ArgumentList '-NoProfile', '-NonInteractive', '-EncodedCommand', '${elevated}'
      exit $process.ExitCode
    `);
    await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', launcher], { windowsHide: true });
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(temporary);
  }
}
