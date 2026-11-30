import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.ROUTINEBAR_HOME || join(homedir(), ".routinebar");
const RUNS = join(HOME, "runs");
const LOGS = join(HOME, "logs");
mkdirSync(RUNS, { recursive: true });
mkdirSync(LOGS, { recursive: true });

const read = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
function write(file, value) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 2));
  renameSync(file + ".tmp", file);
}

const ROUTINES = join(HOME, "routines.json");
const SEEN = join(HOME, "seen.json");
const DISMISSED = join(HOME, "dismissed.json");
const FOLLOWUPS = join(HOME, "followups.json");

export const hasRoutines = () => existsSync(ROUTINES);
export const routines = () => read(ROUTINES, []);
export const routine = (id) => routines().find((r) => r.id === id);
export const saveRoutines = (list) => write(ROUTINES, list);
export function upsertRoutine(r) {
  const list = routines().filter((x) => x.id !== r.id);
  saveRoutines([...list, r]);
}
export const deleteRoutine = (id) => saveRoutines(routines().filter((r) => r.id !== id));

// Records left from T3 point at threads this app can no longer open or message, so their items start over.
const fromT3 = (r) => r?.url?.startsWith("t3-thread://");
export const seen = () => Object.fromEntries(Object.entries(read(SEEN, {})).filter(([, r]) => !fromT3(r)));
export function markSeen(id, record) {
  write(SEEN, { ...seen(), [id]: record });
}

export const dismissed = () => read(DISMISSED, {});
export const saveDismissed = (map) => write(DISMISSED, map);
export const dismiss = (id, value) => saveDismissed({ ...dismissed(), [id]: value });

export const followUps = () => read(FOLLOWUPS, {});
export const saveFollowUp = (id, record) => write(FOLLOWUPS, { ...followUps(), [id]: record });

export const saveRun = (run) => write(join(RUNS, run.id + ".json"), run);
const withoutT3 = (r) => (r?.threads?.some(fromT3) ? { ...r, threads: r.threads.filter((t) => !fromT3(t)) } : r);
export const run = (id) => withoutT3(read(join(RUNS, id + ".json"), null));
// ponytail: reads every run file per call; add an index or pruning if runs/ grows past a few thousand.
export const runs = () =>
  readdirSync(RUNS)
    .filter((f) => f.endsWith(".json"))
    .map((f) => withoutT3(read(join(RUNS, f))))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
// One agent process per phase: stdout to .log, stderr to .err, its exit code to .exit, codex's last message to .out.
export function files(id, phase = "main") {
  const base = phase === "main" ? id : `${id}.${phase}`;
  return { log: join(LOGS, base + ".log"), err: join(LOGS, base + ".err"), exit: join(RUNS, base + ".exit"), out: join(RUNS, base + ".out") };
}
export const text = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
