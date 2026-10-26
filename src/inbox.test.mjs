import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalKey, inboxRuns, fingerprint } from "./inbox.mjs";

const URL_512 = "https://github.com/Acme/Store/pull/512";

test("canonicalKey", () => {
  assert.equal(canonicalKey({ key: "std-512-coupon", url: URL_512 }), "pr:acme/store#512");
  assert.equal(canonicalKey({ key: "STD-512 chris comment", url: `${URL_512}#discussion_r1` }), "pr:acme/store#512");
  assert.equal(canonicalKey({ key: "pr:Acme/Store#512" }), "pr:acme/store#512");
  assert.equal(canonicalKey({ key: "ticket STD-512" }), "jira:STD-512");
  assert.equal(canonicalKey({ key: "coupon-ticket", url: "https://acme.atlassian.net/browse/STD-512" }), "jira:STD-512");
  assert.equal(canonicalKey({ key: "jira:STD-512" }), "jira:STD-512");
  assert.equal(canonicalKey({ key: "release-notes", url: "https://example.com/notes" }), "release-notes");
});

const run = (id, routineId, state, items = [], extra = {}) => ({ id, routineId, state, startedAt: id, finishedAt: id, summary: `summary ${id}`, items, threads: [], ...extra });
const titles = (entries) => entries.map(({ run, items }) => [run.id, run.state, items.map((i) => i.title)]);
const prItem = (title, note) => ({ key: canonicalKey({ key: title, url: URL_512 }), title, url: URL_512, kind: "needs_you", note });

test("two runs of one routine with the same PR show one item from the newer run", () => {
  const runs = [
    run("2026-10-15T10:05", "my-pr-monitoring", "needs_input", [prItem("STD-512 coupon lookup: Chris's blocking comment")]),
    run("2026-10-15T10:00", "my-pr-monitoring", "needs_input", [prItem("fix(coupons): secure STD-512 coupon lookup")]),
  ];
  assert.deepEqual(titles(inboxRuns(runs, {})), [["2026-10-15T10:05", "needs_input", ["STD-512 coupon lookup: Chris's blocking comment"]]]);
});

test("an older failed run is hidden after a newer success", () => {
  const runs = [run("2026-10-15T10:05", "pr-reviews", "done", [prItem("Review PR 512")]), run("2026-10-15T10:00", "pr-reviews", "failed", [], { error: "exit 1" })];
  assert.deepEqual(titles(inboxRuns(runs, {})), [["2026-10-15T10:05", "done", ["Review PR 512"]]]);
});

test("a newer failed run shows alongside the latest success", () => {
  const runs = [run("2026-10-15T10:05", "pr-reviews", "failed", [], { error: "exit 1" }), run("2026-10-15T10:00", "pr-reviews", "done", [prItem("Review PR 512")])];
  assert.deepEqual(titles(inboxRuns(runs, {})), [
    ["2026-10-15T10:05", "failed", []],
    ["2026-10-15T10:00", "done", ["Review PR 512"]],
  ]);
  assert.deepEqual(titles(inboxRuns(runs, { "pr-reviews:failed": "2026-10-15T10:05" })), [["2026-10-15T10:00", "done", ["Review PR 512"]]]);
});

test("a dismissed item stays hidden through rewording until its kind changes", () => {
  const dismissed = { "my-pr-monitoring:pr:acme/store#512": fingerprint({ kind: "needs_you", note: "Chris left a blocking comment" }) };
  const reworded = [run("2026-10-15T10:05", "my-pr-monitoring", "needs_input", [prItem("Reworded title", "Chris replied again")])];
  const nowCode = [run("2026-10-15T10:10", "my-pr-monitoring", "needs_input", [{ ...prItem("Reworded title", "Fix requested"), kind: "code" }])];
  assert.deepEqual(titles(inboxRuns(reworded, dismissed)), []);
  assert.deepEqual(titles(inboxRuns(nowCode, dismissed)), [["2026-10-15T10:10", "needs_input", ["Reworded title"]]]);
});

test("running runs never supersede the latest finished run", () => {
  const runs = [run("2026-10-15T10:05", "pr-reviews", "running", [], { finishedAt: undefined }), run("2026-10-15T10:00", "pr-reviews", "done", [prItem("Review PR 512")])];
  assert.deepEqual(titles(inboxRuns(runs, {})), [["2026-10-15T10:00", "done", ["Review PR 512"]]]);
});

test("a dismissed waiting PR returns when it becomes the user's review or action", () => {
  const waiting = { ...prItem("Fix"), attention: "waiting" };
  const dismissed = { "reviews:pr:acme/store#512": fingerprint(waiting) };
  assert.deepEqual(inboxRuns([run("1", "reviews", "done", [waiting])], dismissed), []);
  for (const attention of ["review", "action"]) {
    assert.equal(inboxRuns([run("2", "reviews", "needs_input", [{ ...waiting, attention }])], dismissed)[0].items.length, 1);
  }
});

test("findThread prefers this routine's thread, then another routine's, then T3 threads", async () => {
  const { findThread } = await import("./inbox.mjs");
  const seen = { "a:jira:SOF-1": { threadId: "t1", url: "u1" }, "b:jira:SOF-2": { threadId: "t2", url: "u2" } };
  const t3 = [
    { id: "a7348e01-0000", title: "Deploy fix", pr: null },
    { id: "bbbb0000-0000", title: "Review", pr: { repository: "Acme/Store", number: 512 } },
    { id: "cccc0000-0000", title: "std-9: coupon lookup", pr: null },
  ];
  assert.deepEqual(findThread("a", { key: "jira:SOF-1" }, seen, t3), { threadId: "t1", url: "u1", own: true });
  assert.deepEqual(findThread("a", { key: "jira:SOF-2" }, seen, t3), { threadId: "t2", url: "u2" });
  assert.equal(findThread("a", { key: "jira:SOF-3", waitingOn: "CI / T3 thread a7348e01" }, seen, t3).threadId, "a7348e01-0000");
  assert.equal(findThread("a", { key: "pr:acme/store#512" }, seen, t3).threadId, "bbbb0000-0000");
  assert.deepEqual(findThread("a", { key: "jira:STD-9" }, seen, t3), { threadId: "cccc0000-0000", url: "t3-thread://v1/cccc0000-0000", title: "std-9: coupon lookup" });
  assert.equal(findThread("a", { key: "jira:STD-99" }, seen, t3), null);
});

const jira = (n, extra = {}) => ({ key: `jira:SOF-${n}`, title: `SOF-${n}`, kind: "needs_you", attention: "action", nextStep: "Decide", ...extra });

test("open items from an earlier run stay until a newer run re-reports, resolves, or the user dismisses them", () => {
  const now = Date.parse("2026-10-19T16:00Z");
  const runs = [
    run("2026-10-19T15:30Z", "sof", "needs_input", [jira(2, { title: "SOF-2 reworded" }), jira(9)], { resolved: ["jira:SOF-3"] }),
    run("2026-10-19T15:17Z", "sof", "needs_input", [jira(1), jira(2), jira(3), { ...jira(4), kind: "fyi" }]),
  ];
  const entries = inboxRuns(runs, {}, now);
  assert.deepEqual(titles(entries), [["2026-10-19T15:30Z", "needs_input", ["SOF-2 reworded", "SOF-9"]], ["2026-10-19T15:17Z", "needs_input", ["SOF-1"]]]);
  assert.equal(entries[1].carried, true);
  assert.deepEqual(titles(inboxRuns(runs, { "sof:jira:SOF-1": fingerprint(jira(1)) }, now)), [["2026-10-19T15:30Z", "needs_input", ["SOF-2 reworded", "SOF-9"]]]);
});

test("carried items expire after CARRY_DAYS and a newer fyi report retires them", () => {
  const runs = [run("2026-10-19T15:30Z", "sof", "done", [{ ...jira(1), kind: "fyi" }]), run("2026-10-18T10:00Z", "sof", "done", [jira(1), jira(2)]), run("2026-09-01T10:00Z", "sof", "done", [jira(3)])];
  assert.deepEqual(titles(inboxRuns(runs, {}, Date.parse("2026-10-19T16:00Z"))), [["2026-10-18T10:00Z", "done", ["SOF-2"]]]);
});

test("only PR and Jira items carry forward, since free-form keys drift between runs", () => {
  const runs = [run("2026-10-19T15:30Z", "sof", "done", []), run("2026-10-19T15:00Z", "sof", "done", [jira(1), { ...jira(2), key: "ops:dbx-reader-creds" }])];
  assert.deepEqual(titles(inboxRuns(runs, {}, Date.parse("2026-10-19T16:00Z"))), [["2026-10-19T15:00Z", "done", ["SOF-1"]]]);
});
