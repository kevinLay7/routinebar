import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root = mkdtempSync(join(tmpdir(), 'rb-editor-'));
process.env.ROUTINEBAR_HOME = root;
const { launchTask, interactiveCommand, session, openSession, sessionScript, sendToSession, isOrcaThread, PR_RULES } = await import('./editor.mjs');
const { DEFAULT_SETTINGS } = await import('./settings.mjs');
const { scheduledArgs, parseOutput } = await import('./runner.mjs');

test('VS Code, Cursor and Terminal launch the selected agent with a persistent task prompt', async () => {
  for (const editor of ['vscode', 'cursor', 'terminal']) {
    const calls = [];
    const launched = await launchTask({ cwd: root, title: 'Fix it', prompt: 'Task with $HOME and `commands`', t3: { useDefaults: true } }, { settings: { ...DEFAULT_SETTINGS, editor, defaultAgent: 'codex' }, exec: async (...args) => calls.push(args) });
    assert.equal(launched.editor, editor);
    const saved = session(launched.threadId);
    assert.equal(saved.config.provider, 'codex');
    assert.equal(saved.prompt, 'Task with $HOME and `commands`\n\n' + PR_RULES);
    assert.equal(launched.url, '#sessions/' + launched.threadId);
    assert.equal(calls.at(-1)[0], '/usr/bin/open');
    assert.deepEqual(calls.at(-1)[1].slice(0, 2), ['-a', 'Terminal']);
    if (editor !== 'terminal') assert.deepEqual(calls[0][1], ['-a', editor === 'vscode' ? 'Visual Studio Code' : 'Cursor', root]);
    const more = []; await openSession(launched.threadId, async (...args) => more.push(args));
    assert.equal(more.length, calls.length);
  }
});
const orcaDeps = (settings, calls = []) => ({ settings, startTerminal: async v => (calls.push(v), { handle: 'term_' + calls.length }) });
test('Orca runs the session script in a terminal and can focus or message it later', async () => {
  const calls = [], focused = [], sent = [];
  const launched = await launchTask({ cwd: root, title: 'Fix it', prompt: 'Hello', t3: { useDefaults: true } }, orcaDeps({ ...DEFAULT_SETTINGS, defaultAgent: 'codex' }, calls));
  assert.deepEqual([launched.editor, launched.url], ['orca', '#sessions/' + launched.threadId]);
  assert.deepEqual([calls[0].cwd, calls[0].title], [root, 'Fix it']);
  assert.equal(calls[0].command, `exec '${join(root, 'sessions', launched.threadId + '.command')}'`);
  const saved = session(launched.threadId);
  assert.deepEqual([saved.terminal, saved.config.provider], ['term_1', 'codex']);
  await openSession(launched.threadId, undefined, { focusTerminal: async h => focused.push(h) });
  assert.deepEqual(focused, ['term_1']);
  const { OrcaError } = await import('./orca.mjs');
  const stale = async () => { throw new OrcaError('terminal_closed', 'closed'); };
  assert.deepEqual(await openSession(launched.threadId, undefined, { focusTerminal: stale, startTerminal: async () => ({ handle: 'term_2' }) }), { ok: true, restarted: true });
  assert.equal(session(launched.threadId).terminal, 'term_2');
  const sendToTerminal = async m => sent.push(m);
  await sendToSession({ threadId: launched.threadId, text: 'Next' }, { sendToTerminal });
  await sendToSession({ threadId: 'term_x', text: 'Other' }, { sendToTerminal });
  assert.deepEqual(sent, [{ handle: 'term_2', text: 'Next' }, { handle: 'term_x', text: 'Other' }]);
  assert.ok(isOrcaThread({ threadId: launched.threadId }));
  assert.ok(isOrcaThread({ url: 'orca-terminal:term_x' }));
  assert.ok(!isOrcaThread({ threadId: 'missing', url: 't3-thread://v1/old' }));
});
test('an existing routine override wins over settings', async () => {
  const override = { provider: 'claudeAgent', model: 'custom', runtimeMode: 'full-access' };
  const launched = await launchTask({ cwd: root, title: 'Task', prompt: 'Hello', t3: override }, orcaDeps({ ...DEFAULT_SETTINGS, defaultAgent: 'codex' }));
  assert.deepEqual(session(launched.threadId).config, override);
});
test('only tasks with an explicit escalation reason launch Opus, including Terminal', async () => {
  const deps = orcaDeps(DEFAULT_SETTINGS);
  const reason = 'Concurrent retries create an ambiguous state transition that needs deeper analysis.';
  const parse = escalationReason => parseOutput('```json\n' + JSON.stringify({ status: 'done', summary: 'Found work', items: [{ key: 'jira:APP-1', title: 'Trace race', kind: 'code', escalationReason }] }) + '\n```').items[0];
  const tasks = [];
  for (const escalationReason of [undefined, '  ', reason]) {
    const item = parse(escalationReason);
    tasks.push(session((await launchTask({ cwd: root, title: item.title, prompt: 'Investigate the retry race.', escalationReason: item.escalationReason }, deps)).threadId));
  }
  assert.deepEqual(tasks.map(t => t.config.model), ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.equal(tasks[2].config.runtimeMode, DEFAULT_SETTINGS.taskPermissions);
  assert.ok(tasks[2].prompt.includes(reason));
  const launched = await launchTask({ cwd: root, title: 'Trace race', prompt: 'Investigate.', escalationReason: reason }, { settings: { ...DEFAULT_SETTINGS, editor: 'terminal' }, exec: async () => {} });
  const task = session(launched.threadId);
  assert.equal(task.config.model, 'claude-opus-5-5');
  assert.ok(readFileSync(join(root, 'sessions', launched.threadId + '.command'), 'utf8').includes('claude-opus-5-5'));
});
test('permission choices reach both interactive and unattended commands', () => {
  assert.deepEqual(interactiveCommand({provider:'claudeAgent',model:'test',runtimeMode:'auto-accept-edits'},DEFAULT_SETTINGS), ['claude','--model','test','--permission-mode','acceptEdits']);
  assert.ok(interactiveCommand({provider:'codex',model:'test',runtimeMode:'approval-required'},DEFAULT_SETTINGS).includes('read-only'));
  assert.ok(interactiveCommand({provider:'codex',model:'test',runtimeMode:'auto-accept-edits'},DEFAULT_SETTINGS).includes('workspace-write'));
  for (const agent of ['claude', 'codex']) {
    assert.ok(scheduledArgs(agent, DEFAULT_SETTINGS)[0].includes('dangerously'));
    assert.ok(!scheduledArgs(agent, { scheduledPermissions:'read-only' }).join(' ').includes('dangerously'));
  }
});
test('Terminal script passes prompt and paths literally without executing their contents', () => {
  const tool = join(root, "fake 'tool"); const output = join(root,'args.json'); const promptPath = join(root, "prompt 'file");
  writeFileSync(tool, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(output)},JSON.stringify(process.argv.slice(2)));`, {mode:0o700});
  const prompt = '$(touch /tmp/routinebar-should-not-exist) `whoami` "quote"';
  writeFileSync(promptPath, prompt);
  const script = join(root,'test.command');writeFileSync(script,sessionScript(root,[tool,'--model','value with spaces'],promptPath));
  execFileSync('/bin/zsh',['-f',script]);
  assert.deepEqual(JSON.parse(readFileSync(output)), ['--model','value with spaces','--',prompt]);
  assert.throws(() => session('../secret'));
});
test.after(() => rmSync(root, {recursive:true,force:true}));
