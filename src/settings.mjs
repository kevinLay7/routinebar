import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { HOME } from './store.mjs';

export const EDITORS = { orca: 'Orca', vscode: 'VS Code', cursor: 'Cursor', terminal: 'Terminal' };
export const DEFAULT_SETTINGS = {
  editor: 'orca', orcaCliPath: '', defaultAgent: 'claude',
  claudeCommand: 'claude', codexCommand: 'codex',
  claudeModel: 'claude-sonnet-5-5', scheduledClaudeModel: 'claude-haiku-5-5', codexModel: 'gpt-6.1-sol',
  taskPermissions: 'auto', scheduledPermissions: 'full-access',
  desktopNotifications: true, notificationMode: 'attention',
};
const file = join(HOME, 'settings.json');
// Settings saved while T3 was supported carry its keys; read them as the Orca equivalents.
function migrate({ t3AppPath, ...s }) {
  return s.editor === 't3' ? { ...s, editor: 'orca' } : s;
}
export const settings = () => ({ ...DEFAULT_SETTINGS, ...(existsSync(file) ? migrate(JSON.parse(readFileSync(file, 'utf8'))) : {}) });
export function validateSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Settings must be an object');
  if (Object.keys(raw).some(k => !Object.hasOwn(DEFAULT_SETTINGS, k))) throw new Error('Unknown setting');
  const s = { ...DEFAULT_SETTINGS, ...raw };
  const oneOf = (k, values) => { if (!values.includes(s[k])) throw new Error(`${k} must be one of ${values.join(', ')}`); };
  oneOf('editor', Object.keys(EDITORS)); oneOf('defaultAgent', ['claude', 'codex']);
  oneOf('taskPermissions', ['approval-required', 'auto-accept-edits', 'auto', 'full-access']);
  oneOf('scheduledPermissions', ['read-only', 'full-access']);
  oneOf('notificationMode', ['attention', 'all']);
  if (typeof s.desktopNotifications !== 'boolean') throw new Error('desktopNotifications must be a boolean');
  for (const k of ['claudeCommand', 'codexCommand', 'claudeModel', 'scheduledClaudeModel', 'codexModel', 'orcaCliPath']) {
    if (typeof s[k] !== 'string' || /[\0\r\n]/.test(s[k])) throw new Error(`${k} must be a single line of text`);
    s[k] = s[k].trim();
    if (k !== 'orcaCliPath' && !s[k]) throw new Error(`${k} is required`);
  }
  for (const k of ['claudeCommand', 'codexCommand']) if (s[k].startsWith('-') || (!isAbsolute(s[k]) && !/^[\w.-]+$/.test(s[k]))) throw new Error(`${k} must be an executable name or absolute path, without arguments`);
  if (s.orcaCliPath && !isAbsolute(s.orcaCliPath)) throw new Error('Orca CLI path must be absolute');
  return s;
}
export function saveSettings(raw) {
  const s = validateSettings(raw);
  writeFileSync(file + '.tmp', JSON.stringify(s, null, 2), { mode: 0o600 }); renameSync(file + '.tmp', file); return s;
}
export function taskConfig(t3, s = settings()) {
  return t3 && !t3.useDefaults ? t3 : { provider: s.defaultAgent === 'claude' ? 'claudeAgent' : 'codex', model: s[`${s.defaultAgent}Model`], runtimeMode: s.taskPermissions };
}
