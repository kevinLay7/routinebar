import { createHash } from "node:crypto";

// Agents word keys differently run to run, so identity comes from the PR url or Jira key when there is one.
export function canonicalKey({ key, url = "" }) {
  const pr = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url) ?? /^pr:([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(key);
  if (pr) return `pr:${pr[1].toLowerCase()}/${pr[2].toLowerCase()}#${pr[3]}`;
  const jira = /\b([A-Z][A-Z0-9]+-\d+)\b/.exec(key) ?? /\b([A-Z][A-Z0-9]+-\d+)\b/.exec(url);
  return jira ? `jira:${jira[1]}` : key;
}

export const fingerprint = (item) => createHash("sha1").update(item.kind + (item.attention && item.attention !== "action" ? `:${item.attention}` : "")).digest("hex").slice(0, 12);
export const itemId = (routineId, item) => `${routineId}:${canonicalKey(item)}`;
export const isDismissed = (dismissed, routineId, item) => dismissed[itemId(routineId, item)] === fingerprint(item);
// Run-level rows (a failed run, a needs_input run without items) are dismissed by run id under these keys.
export const failedId = (routineId) => `${routineId}:failed`;
export const runRowId = (routineId) => `${routineId}:run`;

export const openItems = (run, dismissed) => run.items.filter((i) => i.kind !== "fyi" && !isDismissed(dismissed, run.routineId, i));

export const CARRY_DAYS = 14;
const DAY = 86400e3;

// Agents reword free-form keys run to run, so only PR and Jira keys are trusted to mean the same item later.
const stableKey = (k) => /^pr:.+#\d+$|^jira:[A-Z][A-Z0-9]+-\d+$/.test(k);
// A key's newest report governs it, so an older card never returns once a newer run reported it as fyi or it was dismissed.
const resolvedAfter = (runs, key, at) => runs.some((r) => r.finishedAt > at && r.resolved?.includes(key));

// Per routine: the latest finished non-failed run's open items, plus open PR and Jira items from earlier runs (up to CARRY_DAYS old)
// that no newer run of any routine re-reported or resolved, plus the latest run if it failed after the last success.
// runs must be newest first.
export function inboxRuns(runs, dismissed, now = Date.now()) {
  const out = [];
  const finished = runs.filter((r) => r.state !== "running");
  const ok = finished.filter((r) => r.state !== "failed");
  for (const list of Map.groupBy(finished, (r) => r.routineId).values()) {
    const [latest] = list;
    if (latest.state === "failed" && dismissed[failedId(latest.routineId)] !== latest.id) out.push({ run: latest, items: [] });
  }
  const latestOk = new Set([...Map.groupBy(ok, (r) => r.routineId).values()].map((l) => l[0].id));
  const taken = new Set();
  for (const run of ok) {
    const latest = latestOk.has(run.id);
    if (!latest && now - Date.parse(run.finishedAt) > CARRY_DAYS * DAY) continue;
    const items = openItems(run, dismissed).filter((i) => (latest || stableKey(canonicalKey(i))) && !taken.has(canonicalKey(i)) && !resolvedAfter(ok, canonicalKey(i), run.finishedAt));
    for (const i of run.items) taken.add(canonicalKey(i));
    const itemless = latest && run.state === "needs_input" && !run.items.some((i) => i.kind !== "fyi");
    if (items.length || (itemless && dismissed[runRowId(run.routineId)] !== run.id)) out.push({ run, items, ...(!latest && { carried: true }) });
  }
  return out.sort((a, b) => b.run.finishedAt.localeCompare(a.run.finishedAt));
}

// An item's existing thread: one this routine started, else one another routine started for the same PR or ticket,
// else a live T3 thread the agent named by id prefix, linked to the PR, or titled with the Jira key.
export function findThread(routineId, item, seen, t3Threads = []) {
  const key = canonicalKey(item);
  const own = seen[`${routineId}:${key}`];
  if (own) return { threadId: own.threadId, url: own.url, own: true };
  const other = Object.entries(seen).find(([id]) => id.slice(id.indexOf(":") + 1) === key)?.[1];
  if (other) return { threadId: other.threadId, url: other.url };
  const text = [item.waitingOn, item.nextStep, item.note, item.title].filter(Boolean).join(" ");
  const prefixes = text.match(/\b[0-9a-f]{8}\b/g) ?? [];
  const pr = /^pr:(.+)#(\d+)$/.exec(key);
  const jira = /^jira:(.+)$/.exec(key)?.[1];
  const t = t3Threads.find((t) => prefixes.some((p) => t.id.startsWith(p)))
    ?? (pr && t3Threads.find((t) => t.pr?.repository?.toLowerCase() === pr[1] && t.pr.number === Number(pr[2])))
    ?? (jira && t3Threads.find((t) => new RegExp(`\\b${jira}\\b`, "i").test(t.title)));
  return t ? { threadId: t.id, url: `t3-thread://v1/${t.id}`, title: t.title } : null;
}
