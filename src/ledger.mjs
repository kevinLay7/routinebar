import { canonicalKey, isDismissed } from "./inbox.mjs";

export const MEMORY_DAYS = 14;
const MEMORY_MAX = 80;
const DAY = 86400e3;

const byKey = (map, key) => Object.entries(map).filter(([id]) => id.slice(id.indexOf(":") + 1) === key).map(([, v]) => v);

// Every item any routine has reported, keyed like the inbox, with where it stands now. runs must be newest first.
export function ledger(runs, { dismissed = {}, followUps = {}, seen = {} } = {}) {
  const map = new Map();
  for (const run of runs.filter((r) => r.state === "done" || r.state === "needs_input").reverse()) {
    for (const item of run.items) {
      const key = canonicalKey(item);
      const e = map.get(key) ?? { key, firstSeen: run.finishedAt, routines: [], reports: 0 };
      if (!e.routines.includes(run.routineId)) e.routines.push(run.routineId);
      map.set(key, { ...e, item, runId: run.id, routineId: run.routineId, lastSeen: run.finishedAt, reports: e.reports + 1, resolvedAt: undefined });
    }
    for (const key of run.resolved ?? []) if (map.has(key)) map.get(key).resolvedAt = run.finishedAt;
  }
  return [...map.values()].map(({ item, ...e }) => {
    const thread = seen[`${e.routineId}:${e.key}`] ?? byKey(seen, e.key)[0];
    const followUp = byKey(followUps, e.key).sort((a, b) => b.at.localeCompare(a.at))[0];
    const status = e.resolvedAt ? "resolved"
      : isDismissed(dismissed, e.routineId, item) ? "done"
      : item.kind === "fyi" ? "noted"
      : item.attention === "waiting" ? "waiting"
      : followUp && followUp.at > e.lastSeen ? "decided"
      : thread ? "in_progress"
      : "open";
    const { title, headline, url, kind, nextStep, waitingOn } = item;
    return { ...e, title, headline, url, kind, nextStep, waitingOn, status, ...(thread && { thread: { url: thread.url } }), ...(followUp && { followUp }) };
  }).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function memoryPrompt(entries, routineId, now = Date.now()) {
  const recent = entries.filter((e) => now - Date.parse(e.lastSeen) <= MEMORY_DAYS * DAY).slice(0, MEMORY_MAX);
  if (!recent.length) return "";
  const lines = recent.map((e) => [
    `- ${e.key} [${e.status}] ${e.headline || e.title}`,
    `last reported ${e.lastSeen.slice(0, 16).replace("T", " ")} UTC by ${e.routineId === routineId ? "this routine" : e.routineId}`,
    e.status === "open" && e.nextStep && `next step: ${clip(e.nextStep, 160)}`,
    e.status === "waiting" && e.waitingOn && `waiting on ${e.waitingOn}`,
    e.followUp && `user chose: ${e.followUp.option ?? clip(e.followUp.instructions, 120)}`,
    e.thread && `thread: ${e.thread.url}`,
  ].filter(Boolean).join("; "));
  return `

Already tracked by RoutineBar (shared by all routines, newest first):
${lines.join("\n")}

Use this list so no work is repeated. Do not re-investigate a tracked item from scratch; check only what changed since it was last reported. Re-report each item this routine tracks that still needs the user, with the same key, updating details only where something changed. Items marked done, resolved, decided, or in_progress need no new card unless something new happened; then report it and say what changed in note. Report an item another routine tracks only if you found something new about it. Put the key of every tracked item that is now finished or no longer applies in resolved. Anything not on this list is new.`;
}
