import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as store from "./store.mjs";
import { OrcaDown, orcaRepoRoots } from "./orca.mjs";
import { launchTask, editorName, sendToSession, isOrcaThread, PR_RULES } from "./editor.mjs";
import { localClone, localRepos } from "./importers.mjs";
import { loginPath } from "./runner.mjs";
import { settings } from "./settings.mjs";
import { canonicalKey, itemId } from "./inbox.mjs";

export function parseKey(key) {
  let m = /^pr:([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
  if (m) return { type: "pr", repo: m[1], number: Number(m[2]) };
  m = /^jira:([A-Z][A-Z0-9_]*-\d+)$/.exec(key);
  if (m) return { type: "jira", issue: m[1] };
  return { type: "other" };
}

function isGitHubPr(item, ref) {
  if (ref.type !== "pr") return false;
  try {
    const url = new URL(item.url);
    return url.protocol === "https:" && url.hostname === "github.com" && url.pathname.replace(/\/$/, "") === `/${ref.repo}/pull/${ref.number}`;
  } catch { return false; }
}

function azureBuildUrl(item) {
  return (item.details?.links ?? []).map(link => link.url).find(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname === "dev.azure.com" && /\/_build\/results\/?$/.test(url.pathname) && /^\d+$/.test(url.searchParams.get("buildId") ?? "");
    } catch { return false; }
  });
}

// ROUTINEBAR_GH is read per call so tests can point it at a fake script.
export function gh(args) {
  return new Promise((resolve, reject) =>
    execFile(process.env.ROUTINEBAR_GH || "gh", args, { env: { ...process.env, PATH: loginPath() }, timeout: 60e3, maxBuffer: 32e6 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr).trim() || err.message)) : resolve(stdout),
    ),
  );
}
const ghJson = async (args) => JSON.parse(await gh(args));

// Failed lookups are dropped from the cache so the next inbox poll retries them.
const cache = new Map();
function cached(key, load) {
  if (!cache.has(key)) cache.set(key, load().catch((e) => (cache.delete(key), Promise.reject(e))));
  return cache.get(key);
}
const currentUser = () => cached("user", async () => (await gh(["api", "user", "--jq", ".login"])).trim());
const prAuthor = ({ repo, number }) => cached(`${repo}#${number}`, async () => (await gh(["pr", "view", String(number), "-R", repo, "--json", "author", "--jq", ".author.login"])).trim());

// GitHub-specific actions require a matching GitHub URL; other hosts never invoke gh.
export async function contextFor(item, routine, deps = {}) {
  const ref = parseKey(canonicalKey(item));
  let mine = null;
  if (isGitHubPr(item, ref)) {
    try {
      const [me, author] = await Promise.all([currentUser(), prAuthor(ref)]);
      mine = me === author;
    } catch {}
  }
  return { routine, ref, mine, ...deps };
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
export function checkCounts(rollup) {
  const c = { passed: 0, failed: 0, pending: 0 };
  for (const r of rollup ?? []) {
    const v = r.conclusion || r.state;
    c[PASSED.has(v) ? "passed" : FAILED.has(v) ? "failed" : "pending"]++;
  }
  return c;
}

const PR_FIELDS = "state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefName,title,url";
async function prStatus({ repo, number }) {
  const { statusCheckRollup, ...pr } = await ghJson(["pr", "view", String(number), "-R", repo, "--json", PR_FIELDS]);
  const blocked = pr.state !== "OPEN" ? `the PR is ${pr.state.toLowerCase()}` : pr.isDraft ? "the PR is a draft" : null;
  return { ...pr, checks: checkCounts(statusCheckRollup), blocked };
}

async function mergePreview(ref) {
  const [pr, settings] = await Promise.all([prStatus(ref), ghJson(["api", `repos/${ref.repo}`])]);
  return { ...pr, blocked: pr.blocked ?? (settings.allow_squash_merge ? null : "the repo does not allow squash merges") };
}

async function failedRunIds({ repo, number }) {
  const checks = await ghJson(["pr", "checks", String(number), "-R", repo, "--json", "bucket,link"]);
  return [...new Set(checks.filter((c) => c.bucket === "fail").map((c) => /\/actions\/runs\/(\d+)/.exec(c.link)?.[1]).filter(Boolean))];
}

export const isGitRepo = (p) => typeof p === "string" && isAbsolute(p) && existsSync(join(p, ".git"));
const repoFor = (item, ref) => item.repoPath ?? (ref.type === "pr" ? localClone(ref.repo) : null);
const seenId = (item, ctx) => itemId(ctx.routine.id, item);
// ~/Projects and ~/projects are the same folder on macOS, so dedupe case-insensitively.
async function repoChoices() {
  const seen = new Set();
  return [...(await orcaRepoRoots()), ...localRepos()].filter((p) => isGitRepo(p) && !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase()));
}

// Task actions share the runner's seen.json key, so any thread already made for this item is reused.
function t3Action(label, applies, prompt) {
  return {
    label,
    t3: true,
    appliesTo: (item, ctx) => !!ctx.routine && applies(item, ctx),
    confirm: async (item, ctx) => {
      const known = store.seen()[seenId(item, ctx)];
      if (known) return { reuse: known.url };
      const repoPath = repoFor(item, ctx.ref);
      return repoPath ? { repoPath } : { needsPath: true, repos: await repoChoices() };
    },
    run: async (item, ctx, input) => {
      const known = store.seen()[seenId(item, ctx)];
      if (known) return { message: "Opened the existing thread", threadId: known.threadId, threadUrl: known.url, reused: true };
      const cwd = input.repoPath ?? repoFor(item, ctx.ref);
      if (!cwd) throw new Error("Choose a local repo for this thread");
      let t;
      try {
        t = await (ctx.createThread ?? launchTask)({ cwd, title: item.title, prompt: prompt(item, ctx.ref), t3: ctx.routine.t3, escalationReason: item.escalationReason });
      } catch (e) {
        throw e instanceof OrcaDown ? new Error("Orca is not running; session not started") : e;
      }
      store.markSeen(seenId(item, ctx), { ...t, createdAt: new Date().toISOString() });
      return { message: t.editor ? `Opened in ${editorName()}` : "Thread started", threadId: t.threadId, threadUrl: t.url, reused: false };
    },
  };
}

const prName = (item, { repo, number }) => `${repo}#${number}${item.url ? ` (${item.url})` : ""}`;
const isPr = (ctx) => ctx.ref.type === "pr";
const reviewRequest = (item, ctx) => isGitHubPr(item, ctx.ref) && item.kind === "needs_you" && ctx.mine === false && (item.attention === undefined || item.attention === "review");
const OPEN_LABEL = { pr: "Open PR", jira: "Open ticket", other: "Open link" };

// Order is priority: the first entry that applies and whose primary() holds is the row's primary action.
export const ACTIONS = {
  merge: {
    label: "Merge",
    appliesTo: (item, ctx) => isGitHubPr(item, ctx.ref) && ctx.mine === true,
    primary: (item) => item.kind === "needs_you" && item.attention === undefined,
    done: true,
    confirm: (item, ctx) => mergePreview(ctx.ref),
    run: async (item, { ref }) => {
      const p = await mergePreview(ref);
      if (p.blocked) throw new Error(`Not merged: ${p.blocked}`);
      await gh(["pr", "merge", String(ref.number), "-R", ref.repo, "--squash"]);
      return { message: "Squashed and merged" };
    },
  },
  "review-in-t3": { ...t3Action("Review in {editor}", reviewRequest, (item, ref) =>
    `Review the pull request ${prName(item, ref)} in depth. Read the diff with \`gh pr diff ${ref.number} -R ${ref.repo}\` and the existing discussion with \`gh pr view ${ref.number} -R ${ref.repo} --comments\`. Check correctness, edge cases, tests, and naming.\n\nReply with a list of draft review comments, each with the file and line it belongs to and the comment text, plus an overall verdict. Do not post anything to GitHub: no comments, no reviews, no approvals.`), primary: () => true },
  "start-in-t3": { ...t3Action("Start in {editor}", (item, ctx) => ctx.ref.type === "jira", (item, ref) =>
    [`Implement Jira ticket ${ref.issue}: ${item.title}.`, item.url && `Ticket: ${item.url}`, item.note && `Note: ${item.note}`, "Create a new branch for the work first. Read the ticket with your Jira tools if you have them."].filter(Boolean).join("\n\n")), primary: () => true },
  "address-comments": { ...t3Action("Address comments in {editor}", (item, ctx) => isPr(ctx), (item, ref) =>
    `Address the review comments and failing checks on the pull request ${prName(item, ref)}. ${isGitHubPr(item, ref) ? `Read them with \`gh pr view ${ref.number} -R ${ref.repo} --comments\` and \`gh pr checks ${ref.number} -R ${ref.repo}\`.` : "Use the PR host's tools to read the discussion and the linked CI provider for build status and logs. For Bitbucket use TWG; Azure DevOps builds require Azure tools, not GitHub Actions."} ${item.nextStep ?? ""} ${item.note ?? ""} ${azureBuildUrl(item) ? `Build: ${azureBuildUrl(item)}.` : ""} Check out the PR branch, make the fixes, and push to that same branch. Do not merge the PR.`), primary: (item, ctx) => ctx.mine === true && item.kind === "code" },
  open: {
    label: (ref) => OPEN_LABEL[ref.type],
    appliesTo: (item) => !!item.url,
    primary: () => true,
    href: (item) => item.url,
  },
  approve: {
    label: "Approve",
    appliesTo: reviewRequest,
    done: true,
    confirm: (item, ctx) => prStatus(ctx.ref),
    run: async (item, { ref }) => {
      await gh(["pr", "review", String(ref.number), "-R", ref.repo, "--approve"]);
      return { message: "Approved" };
    },
  },
  "rerun-checks": {
    label: "Re-run failed checks",
    appliesTo: (item, ctx) => isGitHubPr(item, ctx.ref),
    run: async (item, { ref }) => {
      if (!isGitHubPr(item, ref)) throw new Error("Automatic reruns support GitHub Actions only. Open the linked build to rerun checks on its CI provider.");
      const ids = await failedRunIds(ref);
      if (!ids.length) throw new Error("No failed GitHub Actions runs on this PR");
      for (const id of ids) await gh(["run", "rerun", id, "--failed", "-R", ref.repo]);
      return { message: `Re-running ${ids.length} failed ${ids.length === 1 ? "run" : "runs"}` };
    },
  },
  "open-build": {
    label: "Open build in Azure",
    appliesTo: (item) => !!azureBuildUrl(item),
    href: azureBuildUrl,
  },
  "move-to-t3": t3Action("Move to {editor}", () => true, (item) =>
    [item.title, item.note, item.url, item.threadPrompt].filter(Boolean).join("\n\n")),
};

export async function listActions(item, ctx) {
  const list = [];
  for (const [id, a] of Object.entries(ACTIONS)) {
    if (!a.appliesTo(item, ctx)) continue;
    const needsConfirm = a.t3 ? !!(await a.confirm(item, ctx)).needsPath : !!a.confirm;
    const label = typeof a.label === "function" ? a.label(ctx.ref) : a.label;
    list.push({ id, label: a.t3 ? label.replace("{editor}", editorName()) : label, needsConfirm, ...(a.href && { href: a.href(item) }), primary: false });
  }
  const first = list.find((x) => ACTIONS[x.id].primary?.(item, ctx));
  if (first) first.primary = true;
  return list;
}

// Validates the client's input at the boundary; the action re-checks anything that depends on live PR state.
export function parseInput(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("input must be an object");
  const { repoPath, ...rest } = raw;
  if (Object.keys(rest).length) throw new Error(`unknown input ${Object.keys(rest).join(", ")}`);
  if (repoPath !== undefined && !isGitRepo(repoPath)) throw new Error("repoPath must be an absolute path to an existing git repo");
  return repoPath ? { repoPath } : {};
}

export const FOLLOW_UP_AGENTS = ["thread", "default", "claude", "codex"];

export function parseFollowUp(raw, item) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("body must be an object");
  const { option, instructions = "", agent = "thread", ...rest } = raw;
  if (Object.keys(rest).length) throw new Error(`unknown input ${Object.keys(rest).join(", ")}`);
  const choice = option === undefined || option === null ? null : item.details?.options?.find((o) => o.label === option);
  if (option != null && !choice) throw new Error("option must be one of this item's options");
  if (typeof instructions !== "string" || instructions.length > 8000) throw new Error("instructions must be text under 8000 characters");
  if (!FOLLOW_UP_AGENTS.includes(agent)) throw new Error(`agent must be one of ${FOLLOW_UP_AGENTS.join(", ")}`);
  if (!choice && !instructions.trim()) throw new Error("Pick an option or write instructions");
  return { choice, instructions: instructions.trim(), agent };
}

function decisionText({ choice, instructions }) {
  return [
    choice && `I chose: ${choice.label}${choice.detail ? `\n${choice.detail}` : ""}`,
    instructions && `${choice ? "Additional instructions" : "Instructions"}: ${instructions}`,
    choice && "Carry out this option.",
  ].filter(Boolean).join("\n\n");
}

// A new thread knows nothing about the item, so it gets everything the routine reported.
export function followUpPrompt(item, input, thread) {
  const d = item.details ?? {};
  const field = (label, v) => v && `${label}:\n${v}`;
  const options = d.options?.length && `Options:\n${d.options.map((o) => `- ${o.label}${o.recommended ? " (recommended)" : ""}${o.detail ? `: ${o.detail}` : ""}`).join("\n")}`;
  const links = [item.url, ...(d.links ?? []).map((l) => `${l.label}: ${l.url}`)].filter(Boolean);
  return [
    item.headline ? `${item.headline}\n${item.title}` : item.title,
    field("Next step", item.nextStep),
    field("Problem", d.problem),
    field("Cause", d.cause),
    field("Context", d.context),
    field("Note", item.note),
    field("Proposed solution", d.solution),
    options,
    links.length && `Links:\n${links.join("\n")}`,
    thread && `An earlier coding thread worked on this: ${thread.url}`,
    decisionText(input),
  ].filter(Boolean).join("\n\n");
}

// "thread" continues the item's Orca session while its terminal is open; any other agent, a closed terminal, or no thread starts a new one.
export async function followUp(item, ctx, input, deps = {}) {
  const thread = ctx.thread;
  const label = input.choice?.label ?? "your instructions";
  if (input.agent === "thread" && (deps.isOrcaThread ?? isOrcaThread)(thread)) {
    try {
      await (deps.sendMessage ?? sendToSession)({ threadId: thread.threadId, text: `${decisionText(input)}\n\n${PR_RULES}` });
      return { message: `Sent ${label} to the session`, threadId: thread.threadId, threadUrl: thread.url, reused: true };
    } catch (e) {
      if (e instanceof OrcaDown) throw new Error("Orca is not running; nothing was sent");
      if (e.code !== "terminal_closed") throw e;
    }
  }
  const s = deps.settings ?? settings();
  const agent = input.agent === "claude" || input.agent === "codex" ? input.agent : null;
  const t3 = agent ? { provider: agent === "claude" ? "claudeAgent" : "codex", model: s[`${agent}Model`], runtimeMode: s.taskPermissions } : ctx.routine?.t3;
  const cwd = repoFor(item, ctx.ref) ?? ctx.routine?.cwd;
  if (!cwd) throw new Error("No local repo for this item");
  let t;
  try {
    t = await (deps.createThread ?? launchTask)({ cwd, title: item.headline || item.title, prompt: followUpPrompt(item, input, thread), t3, escalationReason: item.escalationReason });
  } catch (e) {
    throw e instanceof OrcaDown ? new Error("Orca is not running; session not started") : e;
  }
  store.markSeen(seenId(item, ctx), { ...t, createdAt: new Date().toISOString() });
  return { message: `Started a session with ${label}`, threadId: t.threadId, threadUrl: t.url, reused: false };
}
