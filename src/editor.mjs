import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { HOME } from './store.mjs';
import { settings, taskConfig, EDITORS } from './settings.mjs';
import { startTerminal, focusTerminal, sendToTerminal } from './orca.mjs';

const exec = promisify(execFile);
const dir = join(HOME, 'sessions');
export const PR_RULES = readFileSync(new URL('../PR_WORKFLOW.md', import.meta.url), 'utf8').trim();
const withRules = prompt => `${prompt}\n\n${PR_RULES}`;
const quote = s => `'${String(s).replace(/'/g, "'\\''")}'`;
export function interactiveCommand(config, s) {
  if (config.provider === 'claudeAgent') return [s.claudeCommand, '--model', config.model, ...(config.runtimeMode === 'full-access' ? ['--dangerously-skip-permissions'] : ['--permission-mode', { 'auto-accept-edits': 'acceptEdits', auto: 'auto' }[config.runtimeMode] ?? 'manual'])];
  return [s.codexCommand, '-m', config.model, ...(config.runtimeMode === 'full-access' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', config.runtimeMode === 'approval-required' ? 'read-only' : 'workspace-write', '--ask-for-approval', 'on-request'])];
}
export function sessionScript(cwd, command, promptPath) {
  return `#!/bin/zsh -l\ncd -- ${quote(cwd)} || exit 1\n${command.map(quote).join(' ')} -- "$(cat -- ${quote(promptPath)})"\n`;
}
export function session(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid session ID');
  const file = join(dir, id + '.json');
  if (!existsSync(file)) throw new Error('Session not found');
  return JSON.parse(readFileSync(file, 'utf8'));
}
export async function openSession(id, run = exec, deps = {}) {
  const task = session(id);
  if (task.editor === 'orca') {
    try {
      return await (deps.focusTerminal ?? focusTerminal)(task.terminal);
    } catch (e) {
      if (e.code !== 'terminal_closed') throw e;
    }
    task.terminal = (await (deps.startTerminal ?? startTerminal)({ cwd: task.cwd, title: task.title, command: `exec ${quote(join(dir, id + '.command'))}` })).handle;
    writeFileSync(join(dir, id + '.json'), JSON.stringify(task, null, 2), { mode: 0o600 });
    return { ok: true, restarted: true };
  }
  if (task.editor !== 'terminal') await run('/usr/bin/open', ['-a', task.editor === 'vscode' ? 'Visual Studio Code' : 'Cursor', task.cwd]);
  await run('/usr/bin/open', ['-a', 'Terminal', join(dir, id + '.command')]);
  return { ok: true };
}
// exec leaves no shell behind once the agent exits, so a later follow-up can't be typed into zsh.
export async function launchTask({ cwd, title, prompt: text, t3, escalationReason }, deps = {}) {
  const prompt = withRules(escalationReason ? `${text}\n\nOpus escalation reason: ${escalationReason}` : text);
  const s = deps.settings ?? settings();
  const config = taskConfig(t3, s);
  const selected = escalationReason ? { ...config, provider: 'claudeAgent', model: 'claude-opus-5-5' } : config;
  if (!isAbsolute(cwd) || !existsSync(cwd)) throw new Error('Task directory does not exist');
  const id = randomUUID();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const task = { id, cwd, title, prompt, editor: s.editor, config: selected, createdAt: new Date().toISOString() };
  const promptPath = join(dir, id + '.txt');
  const scriptPath = join(dir, id + '.command');
  writeFileSync(promptPath, prompt, { mode: 0o600 });
  writeFileSync(scriptPath, sessionScript(cwd, interactiveCommand(task.config, s), promptPath), { mode: 0o700 });
  if (s.editor === 'orca') task.terminal = (await (deps.startTerminal ?? startTerminal)({ cwd, title, command: `exec ${quote(scriptPath)}` })).handle;
  writeFileSync(join(dir, id + '.json'), JSON.stringify(task, null, 2), { mode: 0o600 });
  if (s.editor !== 'orca') await openSession(id, deps.exec ?? exec);
  return { threadId: id, url: `#sessions/${id}`, editor: s.editor };
}
// Orca terminal handles (term_…) come from terminals found in Orca; anything else is one of our sessions.
export function sendToSession({ threadId, text }, deps = {}) {
  const handle = threadId.startsWith('term_') ? threadId : session(threadId).terminal;
  if (!handle) throw new Error('This session has no Orca terminal to send to');
  return (deps.sendToTerminal ?? sendToTerminal)({ handle, text });
}
export function isOrcaThread(thread) {
  if (thread?.url?.startsWith('orca-terminal:')) return true;
  try { return session(thread?.threadId).editor === 'orca'; } catch { return false; }
}
export const editorName = () => EDITORS[settings().editor];
