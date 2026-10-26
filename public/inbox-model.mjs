export function freshnessModel(routines) {
  const active = routines.filter((r) => r.enabled).sort((a, b) =>
    (a.lastCompletedRun?.finishedAt ?? "").localeCompare(b.lastCompletedRun?.finishedAt ?? "") || a.name.localeCompare(b.name));
  const checked = active.filter((r) => r.lastCompletedRun);
  return {
    active,
    oldest: checked[0]?.lastCompletedRun.finishedAt,
    newest: checked.at(-1)?.lastCompletedRun.finishedAt,
    unchecked: active.length - checked.length,
    failed: active.filter((r) => r.lastRun?.state === "failed").length,
    running: active.filter((r) => r.lastRun?.state === "running").length,
  };
}

export const ASKS = ["decide", "approve", "continue", "do"];

// Items from before the agent reported an ask fall back to the verb their next step opens with.
export function askOf(item) {
  if (ASKS.includes(item?.ask)) return item.ask;
  const verb = item?.nextStep?.trim().split(/\s/)[0].toLowerCase().replace(/\W+$/, "");
  return /^(decide|choose|pick)$/.test(verb) ? "decide" : verb === "approve" ? "approve" : /^(continue|resume)$/.test(verb) ? "continue" : "do";
}

export function inboxModel(entries) {
  const groups = { review: [], decide: [], approve: [], action: [], waiting: [], t3: [], failed: [] };
  for (const e of entries) {
    if (e.state === "failed") { groups.failed.push({ e, key: e.runId }); continue; }
    if (!e.items.length) { groups.action.push({ e, key: e.runId }); continue; }
    for (const item of e.items) {
      const thread = item.kind === "code" && e.threads?.find((t) => t.key === item.key);
      const ask = askOf(item);
      const group = item.attention === "waiting" ? "waiting" : thread || item.followUp?.pending ? "t3" : item.attention === "review" ? "review" : ask === "decide" || ask === "approve" ? ask : "action";
      groups[group].push({ e, item, thread, key: `${e.runId}|${item.key}` });
    }
  }
  for (const list of Object.values(groups)) list.sort((a, b) => !!b.item?.risk - !!a.item?.risk);
  return groups;
}

export function summaryLine({ review, decide, approve, action, waiting, t3, failed }) {
  const actionable = review.length + decide.length + approve.length + action.length + failed.length;
  const total = actionable + waiting.length + t3.length;
  if (!total) return null;
  const parts = [
    review.length && `${review.length} ${review.length === 1 ? "PR" : "PRs"} to review`,
    decide.length && `${decide.length} ${decide.length === 1 ? "decision" : "decisions"}`,
    approve.length && `${approve.length} ${approve.length === 1 ? "approval" : "approvals"}`,
    action.length && `${action.length} ${action.length === 1 ? "next step" : "next steps"} for you`,
    waiting.length && `${waiting.length} waiting on others`,
    t3.length && `${t3.length} coding sessions`,
    failed.length && `${failed.length} failed ${failed.length === 1 ? "run" : "runs"}`,
  ].filter(Boolean);
  return { total, actionable, head: actionable ? `${actionable} ${actionable === 1 ? "thing needs" : "things need"} you` : "Nothing needs you right now", parts };
}

const squash = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Punctuation is ignored so "std 512", "std-512" and "STD512" all find STD-512.
export function matchesQuery(fields, q) {
  const terms = String(q ?? "").split(/\s+/).map(squash).filter(Boolean);
  const hay = fields.map(squash).join(" ");
  return terms.every((t) => hay.includes(t));
}

export const rowFields = ({ e, item, thread }) => item
  ? [item.key, item.title, item.headline, item.note, item.nextStep, item.waitingOn, item.url, thread?.title, item.thread?.title, e.routineName]
  : [e.summary, e.error, e.routineName];

export function filterInbox(groups, q) {
  if (!q?.trim()) return groups;
  return Object.fromEntries(Object.entries(groups).map(([g, list]) => [g, list.filter((r) => matchesQuery(rowFields(r), q))]));
}
