import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { settings } from './settings.mjs';

const exec = promisify(execFile);
export const BUNDLED_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca';
export class OrcaDown extends Error {}
export class OrcaError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function resolveOrcaCli(s = settings()) {
  if (s.orcaCliPath) {
    if (!existsSync(s.orcaCliPath)) throw new Error('The configured Orca CLI does not exist. Update its path in Settings.');
    return s.orcaCliPath;
  }
  if (existsSync(BUNDLED_CLI)) return BUNDLED_CLI;
  throw new Error('Orca was not found. Set its CLI path in Settings.');
}

// Every Orca command answers {ok, result} or {ok: false, error: {code, message}} on stdout, exiting 1 on failure.
export async function orca(args, { run = exec, cli } = {}) {
  let stdout;
  try {
    ({ stdout } = await run(cli ?? resolveOrcaCli(), [...args, '--json'], { maxBuffer: 16 << 20, timeout: 120e3 }));
  } catch (e) {
    stdout = e.stdout;
    if (!stdout) throw new OrcaDown(`Orca is not reachable: ${String(e.stderr || e.message).trim()}`);
  }
  let res;
  try { res = JSON.parse(stdout); } catch { throw new Error(`Unexpected Orca output: ${String(stdout).slice(0, 200)}`); }
  if (res.ok) return res.result;
  const { code = 'unknown', message = code } = res.error ?? {};
  if (/runtime|unreachable|not_running|connect/i.test(code)) throw new OrcaDown(`Orca is not running (${code}). Open Orca and try again.`);
  throw new OrcaError(code, message);
}

export async function checkOrca(deps) {
  const status = await orca(['status'], deps);
  if (!status.runtime?.reachable) throw new OrcaDown('Orca is not running. Open Orca and try again.');
  return { ok: true, cliPath: deps?.cli ?? resolveOrcaCli(), version: status.runtime.appVersion };
}

async function git(cwd, args, run) {
  try { return resolve(cwd, (await run('git', ['-C', cwd, ...args])).stdout.trim()); } catch { return null; }
}

// Orca only resolves exact workspace roots, so try the directory, its git root, then the main checkout,
// registering the repo when none is known. The session script cds to the real directory either way.
export async function startTerminal({ cwd, title, command }, { run = exec, cli } = {}) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel'], run);
  const common = top && await git(cwd, ['rev-parse', '--git-common-dir'], run);
  const main = common && common.endsWith('/.git') ? dirname(common) : top;
  const roots = [...new Set([cwd, top, main].filter(Boolean))];
  const create = root => orca(['terminal', 'create', '--worktree', `path:${root}`, '--title', title, '--command', command], { run, cli });
  for (const root of roots) {
    try { return (await create(root)).terminal; } catch (e) { if (e.code !== 'selector_not_found') throw e; }
  }
  const root = roots.at(-1);
  await orca(['repo', 'add', '--path', root, '--kind', existsSync(join(root, '.git')) ? 'git' : 'folder'], { run, cli });
  return (await create(root)).terminal;
}

const CLOSED = new Set(['terminal_handle_stale', 'terminal_not_writable']);
async function onTerminal(args, deps) {
  try {
    return await orca(args, deps);
  } catch (e) {
    if (CLOSED.has(e.code)) throw new OrcaError('terminal_closed', 'The Orca terminal for this task has closed.');
    throw e;
  }
}

export const sendToTerminal = ({ handle, text }, deps) => onTerminal(['terminal', 'send', '--terminal', handle, '--text', text, '--enter'], deps);

export async function focusTerminal(handle, deps) {
  await onTerminal(['terminal', 'switch', '--terminal', handle], deps);
  return { ok: true };
}

export async function orcaRepoRoots(deps) {
  try { return (await orca(['repo', 'list'], deps)).repos.map(r => r.path); } catch { return []; }
}

// Live Orca terminals, as threads the inbox can match to items. Empty when Orca can't be reached.
export async function orcaThreads(deps) {
  try {
    return (await orca(['terminal', 'list'], deps)).terminals.map(t => ({ id: t.handle, title: t.title ?? '', url: `orca-terminal:${t.handle}` }));
  } catch { return []; }
}
