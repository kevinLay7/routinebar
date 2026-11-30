import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "rb-actions-test-"));
process.env.ROUTINEBAR_HOME = join(dir, "home");
const log = join(dir, "gh.log");
const prFile = join(dir, "pr.json");
const fake = join(dir, "gh");
writeFileSync(
  fake,
  `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "api user") echo kevin ;;
  "api repos/acme/app") echo '{"allow_squash_merge":true,"allow_merge_commit":false,"allow_rebase_merge":true}' ;;
  "pr view") case "$*" in *author*) echo kevin ;; *) cat "${prFile}" ;; esac ;;
  "pr checks") echo '[{"bucket":"fail","link":"https://github.com/acme/app/actions/runs/555/job/1"},{"bucket":"fail","link":"https://github.com/acme/app/actions/runs/555/job/2"},{"bucket":"pass","link":"https://github.com/acme/app/actions/runs/777/job/3"}]' ;;
  "pr merge") echo merged ;;
  "run rerun") ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`,
);
chmodSync(fake, 0o755);
process.env.ROUTINEBAR_GH = fake;

const { parseKey, listActions, contextFor, ACTIONS, parseInput, parseFollowUp, followUpPrompt, followUp } = await import("./actions.mjs");
const { PR_RULES } = await import("./editor.mjs");
const store = await import("./store.mjs");

const routine = { id: "r1", t3: { provider: "claudeAgent", model: "claude-haiku-4-5", runtimeMode: "approval-required" } };
const pr = (state, isDraft) =>
  writeFileSync(prFile, JSON.stringify({ state, isDraft, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED", statusCheckRollup: [{ conclusion: "SUCCESS" }, { state: "PENDING" }, { conclusion: "FAILURE" }], headRefName: "feat", title: "Feat", url: "https://github.com/acme/app/pull/12" }));
const ghCalls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

test("key parser", () => {
  assert.deepEqual(parseKey("pr:acme/app#12"), { type: "pr", repo: "acme/app", number: 12 });
  assert.deepEqual(parseKey("pr:my.org/some-repo_x#7"), { type: "pr", repo: "my.org/some-repo_x", number: 7 });
  assert.deepEqual(parseKey("jira:SOF-42"), { type: "jira", issue: "SOF-42" });
  assert.deepEqual(parseKey("pr:acme#12"), { type: "other" });
  assert.deepEqual(parseKey("note:whatever"), { type: "other" });
});

test("applicable actions per item, primary marked with *", async () => {
  const ids = async (item, mine) => (await listActions(item, { routine, ref: parseKey(item.key), mine })).map((a) => (a.primary ? `${a.id}*` : a.id));
  const url = "https://example.com/x";
  assert.deepEqual(await ids({ key: "pr:acme/app#1", kind: "needs_you", url: "https://github.com/acme/app/pull/1" }, true), ["merge*", "address-comments", "open", "rerun-checks", "move-to-t3"]);
  assert.deepEqual(await ids({ key: "pr:acme/app#2", kind: "code", url: "https://github.com/acme/app/pull/2" }, true), ["merge", "address-comments*", "open", "rerun-checks", "move-to-t3"]);
  assert.deepEqual(await ids({ key: "pr:acme/app#3", kind: "needs_you", url: "https://github.com/acme/app/pull/3" }, false), ["review-in-t3*", "address-comments", "open", "approve", "rerun-checks", "move-to-t3"]);
  assert.deepEqual(await ids({ key: "pr:acme/app#4", kind: "needs_you", url: "https://github.com/acme/app/pull/4" }, null), ["address-comments", "open*", "rerun-checks", "move-to-t3"]);
  assert.deepEqual(await ids({ key: "jira:SOF-42", kind: "code", url }, null), ["start-in-t3*", "open", "move-to-t3"]);
  assert.deepEqual(await ids({ key: "misc", kind: "needs_you" }, null), ["move-to-t3"]);
  const noRepo = await listActions({ key: "misc", kind: "needs_you" }, { routine, ref: parseKey("misc"), mine: null });
  assert.deepEqual(noRepo, [{ id: "move-to-t3", label: "Move to Orca", needsConfirm: true, primary: false }]);
});

test("waiting PRs do not ask for review or make merge the primary action", async () => {
  const item = { key: "pr:acme/app#1", kind: "needs_you", attention: "waiting", url: "https://github.com/acme/app/pull/1" };
  for (const mine of [true, false]) {
    const actions = await listActions(item, { routine, ref: parseKey(item.key), mine });
    assert.equal(actions.find(a => a.primary)?.id, "open");
    assert.equal(actions.some(a => ["review-in-t3", "approve"].includes(a.id)), false);
  }
  const review = await listActions({ ...item, attention: "review" }, { routine, ref: parseKey(item.key), mine: false });
  assert.equal(review.find(a => a.primary)?.id, "review-in-t3");
});

test("merge always squashes, and blocks draft or closed PRs", async () => {
  const item = { key: "pr:acme/app#12", kind: "needs_you", title: "Feat", url: "https://github.com/acme/app/pull/12" };
  const ctx = await contextFor(item, routine);
  assert.equal(ctx.mine, true);
  pr("OPEN", false);
  const preview = await ACTIONS.merge.confirm(item, ctx);
  assert.deepEqual([preview.checks, preview.blocked], [{ passed: 1, failed: 1, pending: 1 }, null]);
  rmSync(log, { force: true });
  assert.deepEqual(await ACTIONS.merge.run(item, ctx, {}), { message: "Squashed and merged" });
  assert.equal(ghCalls().at(-1), "pr merge 12 -R acme/app --squash");

  for (const [state, draft, why] of [["OPEN", true, "Not merged: the PR is a draft"], ["CLOSED", false, "Not merged: the PR is closed"]]) {
    pr(state, draft);
    rmSync(log, { force: true });
    await assert.rejects(ACTIONS.merge.run(item, ctx, {}), { message: why });
    assert.equal(ghCalls().some((l) => l.startsWith("pr merge")), false);
  }
});

test("rerun-checks reruns each failed Actions run once", async () => {
  rmSync(log, { force: true });
  const item = { key: "pr:acme/app#12", kind: "code", title: "Feat", url: "https://github.com/acme/app/pull/12" };
  assert.deepEqual(await ACTIONS["rerun-checks"].run(item, { routine, ref: parseKey(item.key) }, {}), { message: "Re-running 1 failed run" });
  assert.deepEqual(ghCalls(), ["pr checks 12 -R acme/app --json bucket,link", "run rerun 555 --failed -R acme/app"]);
});

test("Bitbucket PRs open Azure builds and never invoke GitHub actions", async () => {
  rmSync(log, { force: true });
  const build = "https://dev.azure.com/tommycarwash/project/_build/results?buildId=16067";
  const item = { key: "pr:tommycarwash/backend#1176", title: "Fix Test build", kind: "needs_you", attention: "action", url: "https://bitbucket.org/tommycarwash/backend/pull-requests/1176", details: { links: [{ label: "Build 16067", url: build }] } };
  const ctx = await contextFor(item, routine);
  assert.equal(ctx.mine, null);
  const actions = await listActions(item, ctx);
  assert.equal(actions.some(a => ["rerun-checks", "merge", "approve", "review-in-t3"].includes(a.id)), false);
  assert.equal(actions.find(a => a.id === "open-build").href, build);
  await assert.rejects(ACTIONS["rerun-checks"].run(item, ctx, {}), /GitHub Actions only/);
  assert.deepEqual(ghCalls(), []);
  const created = [];
  await ACTIONS["address-comments"].run(item, { ...ctx, createThread: async args => { created.push(args); return { threadId: "bb", url: "t3-thread://bb" }; } }, { repoPath: dir });
  assert.ok(created[0].prompt.includes(build));
  assert.ok(created[0].prompt.includes("Bitbucket use TWG"));
  assert.equal(created[0].prompt.includes("gh pr"), false);
});

test("unknown PR hosts do not offer GitHub mutations", async () => {
  for (const url of [undefined, "https://example.com/x", "https://github.com.evil.test/acme/app/pull/12"]) {
    rmSync(log, { force: true });
    const item = { key: "pr:acme/app#12", title: "Unknown host", kind: "needs_you", url };
    const ctx = await contextFor(item, routine);
    assert.equal(ctx.mine, null);
    const actions = await listActions(item, { ...ctx, mine: true });
    assert.equal(actions.some(a => ["rerun-checks", "merge", "approve"].includes(a.id)), false);
    assert.deepEqual(ghCalls(), []);
  }
});

test("task actions create one session per item and reuse it through seen.json", async () => {
  const calls = [];
  const createThread = async (args) => (calls.push(args), { threadId: "t-1", url: "http://t3/env/t-1" });
  const item = { key: "jira:SOF-42", kind: "code", title: "Fix login", repoPath: "/tmp/repo" };
  const ctx = { routine, ref: parseKey(item.key), mine: null, createThread };
  assert.deepEqual(await ACTIONS["start-in-t3"].run(item, ctx, {}), { message: "Thread started", threadId: "t-1", threadUrl: "http://t3/env/t-1", reused: false });
  assert.deepEqual(await ACTIONS["move-to-t3"].run(item, ctx, {}), { message: "Opened the existing thread", threadId: "t-1", threadUrl: "http://t3/env/t-1", reused: true });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].cwd, calls[0].title, calls[0].t3], ["/tmp/repo", "Fix login", routine.t3]);
  assert.equal(store.seen()["r1:jira:SOF-42"].url, "http://t3/env/t-1");

  store.markSeen("r1:pr:acme/app#9", { threadId: "old", url: "http://t3/env/old" });
  const pr9 = { key: "pr:acme/app#9", kind: "code", title: "Old" };
  const throwing = { ...ctx, ref: parseKey(pr9.key), createThread: () => assert.fail("must not create") };
  assert.deepEqual(await ACTIONS["address-comments"].confirm(pr9, throwing), { reuse: "http://t3/env/old" });
  assert.equal((await ACTIONS["address-comments"].run(pr9, throwing, {})).reused, true);
});

test("input validation", () => {
  assert.deepEqual(parseInput(undefined), {});
  assert.throws(() => parseInput({ method: "rebase" }), { message: "unknown input method" });
  assert.throws(() => parseInput({ repoPath: dir }), { message: "repoPath must be an absolute path to an existing git repo" });
  assert.throws(() => parseInput({ force: true }), { message: "unknown input force" });
});

const decision = { key: "jira:SOF-1040", title: "SOF-1040 Slow coupon lookups", headline: "Approve the prod index fix", nextStep: "Approve and schedule", details: { problem: "Lookups are slow", options: [{ label: "Ship PR 1166", detail: "and drop the unused index", recommended: true }, { label: "Drop the index now" }] } };

test("follow-up input is validated against the item's options", () => {
  assert.deepEqual(parseFollowUp({ option: "Drop the index now" }, decision), { choice: { label: "Drop the index now" }, instructions: "", agent: "thread" });
  assert.equal(parseFollowUp({ instructions: "  wait for Monday ", agent: "codex" }, decision).instructions, "wait for Monday");
  assert.throws(() => parseFollowUp({ option: "Something invented" }, decision), /one of this item's options/);
  assert.throws(() => parseFollowUp({ instructions: "   " }, decision), /Pick an option/);
  assert.throws(() => parseFollowUp({ option: "Ship PR 1166", agent: "gpt" }, decision), /agent must be/);
  assert.throws(() => parseFollowUp({ option: "Ship PR 1166", extra: 1 }, decision), /unknown input extra/);
});

test("a new thread's prompt carries the item context and the choice", () => {
  const prompt = followUpPrompt(decision, { choice: decision.details.options[0], instructions: "Do it off-hours" }, { url: "t3-thread://v1/old" });
  for (const part of ["Approve the prod index fix", "Problem:\nLookups are slow", "- Ship PR 1166 (recommended): and drop the unused index", "t3-thread://v1/old", "I chose: Ship PR 1166\nand drop the unused index", "Additional instructions: Do it off-hours"]) assert.ok(prompt.includes(part), part);
});

test("follow-up continues the Orca session, or starts a new one with the chosen agent", async () => {
  const sent = [], created = [];
  const deps = { sendMessage: async (m) => sent.push(m), isOrcaThread: (t) => t.url === "orca-terminal:old", createThread: async (t) => (created.push(t), { threadId: "new", url: "#sessions/new" }), settings: { codexModel: "gpt-x", taskPermissions: "auto" } };
  const ctx = { routine: { ...routine, cwd: dir }, ref: { type: "jira", issue: "SOF-1040" }, thread: { threadId: "old", url: "orca-terminal:old" } };
  const input = { choice: decision.details.options[1], instructions: "", agent: "thread" };
  assert.equal((await followUp(decision, ctx, input, deps)).threadUrl, "orca-terminal:old");
  assert.deepEqual(sent, [{ threadId: "old", text: "I chose: Drop the index now\n\nCarry out this option.\n\n" + PR_RULES }]);
  assert.equal(created.length, 0);

  const res = await followUp(decision, ctx, { ...input, agent: "codex" }, deps);
  assert.equal(res.threadUrl, "#sessions/new");
  assert.deepEqual(created[0].t3, { provider: "codex", model: "gpt-x", runtimeMode: "auto" });
  assert.equal(created[0].cwd, dir);
  assert.equal(store.seen()["r1:jira:SOF-1040"].threadId, "new");

  await followUp(decision, { ...ctx, thread: { threadId: "s", url: "#sessions/s" } }, input, deps);
  assert.deepEqual(created[1].t3, routine.t3);

  const { OrcaError } = await import("./orca.mjs");
  const closed = { ...deps, sendMessage: async () => { throw new OrcaError("terminal_closed", "closed"); } };
  assert.equal((await followUp(decision, ctx, input, closed)).threadUrl, "#sessions/new", "a closed terminal starts a new session");
  assert.equal(created.length, 3);
});
