import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ROUTINEBAR_HOME = mkdtempSync(join(tmpdir(), "rb-store-test-"));
const { linkThreads } = await import("./runner.mjs");
const store = await import("./store.mjs");

test("a record left from T3 does not count as an existing session", async () => {
  writeFileSync(join(process.env.ROUTINEBAR_HOME, "seen.json"), JSON.stringify({ "old:pr:acme/app#7": { threadId: "t", url: "t3-thread://v1/t", editor: "t3" }, "old:pr:acme/app#8": { threadId: "s", url: "#sessions/s", editor: "orca" } }));
  assert.deepEqual(Object.keys(store.seen()), ["old:pr:acme/app#8"]);
  const created = [];
  const create = async (t) => (created.push(t), { threadId: "new", url: "#sessions/new", editor: "orca" });
  await linkThreads({ id: "old", cwd: "/tmp" }, [{ kind: "code", key: "pr:acme/app#7", title: "Fix" }], async () => {}, create);
  assert.equal(created.length, 1);
  assert.equal(store.seen()["old:pr:acme/app#7"].url, "#sessions/new");
});

test("a stored run drops its T3 thread links", () => {
  store.saveRun({ id: "r1", startedAt: "2026-01-01T00:00:00Z", threads: [{ key: "a", url: "t3-thread://v1/a" }, { key: "b", url: "#sessions/b" }] });
  assert.deepEqual(store.run("r1").threads, [{ key: "b", url: "#sessions/b" }]);
  assert.deepEqual(store.runs()[0].threads, [{ key: "b", url: "#sessions/b" }]);
});
