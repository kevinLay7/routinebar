import { test } from "node:test";
import assert from "node:assert/strict";
import { ledger, memoryPrompt } from "./ledger.mjs";
import { fingerprint } from "./inbox.mjs";

const run = (id, routineId, items, extra = {}) => ({ id, routineId, state: "needs_input", startedAt: id, finishedAt: id, items, threads: [], ...extra });
const jira = (n, extra = {}) => ({ key: `jira:SOF-${n}`, title: `SOF-${n}`, kind: "needs_you", attention: "action", nextStep: `Decide ${n}`, ...extra });

test("the ledger tracks each key across runs and routines with its current status", () => {
  const runs = [
    run("2026-10-19T15:30Z", "sof", [jira(1, { title: "SOF-1 new title" }), jira(5, { attention: "waiting", waitingOn: "Mikko" })], { resolved: ["jira:SOF-2"] }),
    run("2026-10-19T15:20Z", "prs", [jira(1), { ...jira(6), kind: "fyi" }]),
    run("2026-10-19T15:17Z", "sof", [jira(1), jira(2), jira(3), jira(4), jira(7)]),
    { ...run("2026-10-19T15:40Z", "sof", [jira(8)]), state: "failed" },
  ];
  const entries = ledger(runs, {
    dismissed: { "sof:jira:SOF-3": fingerprint(jira(3)) },
    followUps: { "sof:jira:SOF-4": { option: "Ship it", at: "2026-10-19T15:25Z" } },
    seen: { "prs:jira:SOF-7": { url: "t3-thread://v1/t7" } },
  });
  const by = Object.fromEntries(entries.map((e) => [e.key, e]));
  assert.deepEqual(entries.map((e) => [e.key, e.status]), [["jira:SOF-1", "open"], ["jira:SOF-5", "waiting"], ["jira:SOF-6", "noted"], ["jira:SOF-2", "resolved"], ["jira:SOF-3", "done"], ["jira:SOF-4", "decided"], ["jira:SOF-7", "in_progress"]]);
  assert.deepEqual([by["jira:SOF-1"].title, by["jira:SOF-1"].firstSeen, by["jira:SOF-1"].reports, by["jira:SOF-1"].routines], ["SOF-1 new title", "2026-10-19T15:17Z", 3, ["sof", "prs"]]);
  assert.equal(by["jira:SOF-7"].thread.url, "t3-thread://v1/t7");
  assert.equal(by["jira:SOF-8"], undefined);
});

test("the memory prompt lists recent tracked items and says how to treat them", () => {
  const entries = ledger([run("2026-10-19T15:17Z", "sof", [jira(1)]), run("2026-08-01T00:00Z", "sof", [jira(2)])], { followUps: { "sof:jira:SOF-1": { option: "Ship it", at: "2026-10-19T15:25Z" } } });
  const prompt = memoryPrompt(entries, "sof", Date.parse("2026-10-19T16:00Z"));
  assert.match(prompt, /- jira:SOF-1 \[decided\] SOF-1; last reported 2026-10-19 15:17 UTC by this routine; user chose: Ship it/);
  assert.doesNotMatch(prompt, /SOF-2/);
  assert.match(prompt, /in resolved/);
  assert.equal(memoryPrompt([], "sof"), "");
});
