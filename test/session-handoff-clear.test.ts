import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { clearSession, saveSession } = await import("../src/gateway/sessions.js");
const { handoffAfterClear } = await import("../src/gateway/session-handoff.ts");

test("a clear applies only to its thread and survives replacement of the native ID", async () => {
  const slug = "handoff";
  const before = Date.now();
  await clearSession(slug, "one");
  const cutoff = handoffAfterClear(slug, "one");
  assert.ok(cutoff >= before);
  await saveSession(slug, "one", "new", "claude");
  assert.equal(handoffAfterClear(slug, "one"), cutoff);
  assert.equal(handoffAfterClear(slug, "two"), 0);
});

test("replacing a legacy clear marker pins a conservative replay cutoff", async () => {
  getDb().prepare("INSERT INTO sessions(slug, thread_key, session_id) VALUES(?, ?, '')").run("older", "one");
  const before = Date.now();
  await saveSession("older", "one", "new", "codex");
  assert.ok(handoffAfterClear("older", "one") >= before);
});
