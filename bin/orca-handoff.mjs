#!/usr/bin/env node
// Hands a Jira ticket off to Claude in a new Orca worktree.
//
// Usage:
//   node orca-handoff.mjs --repo <path> --title <title> --branch <branch> --prompt-file <file> [--base <branch>] [--no-fetch]
//   --escalation-reason "reason" uses Opus 5.5 for a task requiring deeper reasoning.
//   --no-fetch bases the worktree on the locally cached origin/<base> instead of fetching first.
//   node orca-handoff.mjs --probe            # checks that Orca is reachable, creates nothing
//
// Prints {terminal, worktreePath, worktreeId, branch, reference}. The agent runs with full access, unattended.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.ROUTINEBAR_HOME || join(homedir(), '.routinebar');
const SETTINGS = existsSync(join(HOME, 'settings.json')) ? JSON.parse(readFileSync(join(HOME, 'settings.json'), 'utf8')) : {};
const BUNDLED = '/Applications/Orca.app/Contents/Resources/bin/orca';
const CLI = process.env.ORCA_CLI || SETTINGS.orcaCliPath || (existsSync(BUNDLED) ? BUNDLED : 'orca');
const CLAUDE = SETTINGS.claudeCommand || 'claude';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}

function fail(msg) {
  console.error(`orca-handoff: ${msg}`);
  process.exit(1);
}

function orca(args) {
  let stdout;
  try {
    stdout = execFileSync(CLI, [...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 });
  } catch (e) {
    stdout = e.stdout;
    if (!stdout) fail(`Orca CLI failed (${CLI}): ${String(e.stderr || e.message).trim()} — is Orca running?`);
  }
  const res = JSON.parse(stdout);
  if (!res.ok) throw Object.assign(new Error(`${args.slice(0, 2).join(' ')}: ${res.error?.message ?? res.error?.code}`), { code: res.error?.code });
  return res.result;
}

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.probe) {
    const status = orca(['status']);
    console.log(JSON.stringify({ ok: !!status.runtime?.reachable, version: status.runtime?.appVersion }, null, 2));
    return;
  }

  for (const k of ['repo', 'title', 'branch', 'prompt-file']) if (!args[k]) fail(`missing --${k}`);
  const reason = args['escalation-reason'];
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim())) fail('--escalation-reason requires a reason');
  const repo = args.repo.replace(/\/$/, '');
  const base = args.base || 'master';
  const policy = readFileSync(join(HOME, 'pr-workflow.md'), 'utf8');
  const brief = `${readFileSync(args['prompt-file'], 'utf8')}\n\n${policy}`;
  const text = reason ? `${brief}\n\nOpus escalation reason: ${reason}` : brief;

  if (!args['no-fetch']) {
    try { execFileSync('git', ['-C', repo, 'fetch', 'origin', base], { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { fail(`git fetch origin ${base} failed: ${String(e.stderr || e.message).trim()}`); }
  }

  let worktree;
  try {
    ({ worktree } = orca(['worktree', 'create', '--repo', `path:${repo}`, '--name', args.branch, '--branch', args.branch, '--base-branch', `origin/${base}`, '--no-parent']));
  } catch (e) {
    fail(`worktree create failed: ${e.message}`);
  }

  // Linking the Jira key lets `orca reference find <KEY>` locate the worktree; it needs a Jira site set up in Orca.
  const key = /^[A-Z][A-Z0-9]+-\d+\b/.exec(args.title)?.[0];
  let reference = null;
  if (key) {
    try { orca(['reference', 'add', key, '--worktree', `path:${worktree.path}`]); reference = key; } catch {}
  }

  mkdirSync(join(HOME, 'handoffs'), { recursive: true, mode: 0o700 });
  const promptPath = join(HOME, 'handoffs', `${randomUUID()}.txt`);
  writeFileSync(promptPath, text, { mode: 0o600 });
  const model = reason ? 'claude-opus-5-5' : 'claude-sonnet-5-5';
  // exec leaves no shell behind once Claude exits, so nothing later can be typed into zsh.
  const command = `exec ${[CLAUDE, '--model', model, '--effort', 'medium', '--dangerously-skip-permissions'].map(quote).join(' ')} -- "$(cat -- ${quote(promptPath)})"`;
  let terminal;
  try {
    ({ terminal } = orca(['terminal', 'create', '--worktree', `path:${worktree.path}`, '--title', args.title, '--command', command]));
  } catch (e) {
    fail(`agent terminal not started: ${e.message}; worktree ${worktree.path} exists, inspect it before retrying`);
  }
  console.log(JSON.stringify({ terminal: terminal.handle, worktreePath: worktree.path, worktreeId: worktree.id, branch: worktree.branch.replace(/^refs\/heads\//, ''), reference }));
}

main();
