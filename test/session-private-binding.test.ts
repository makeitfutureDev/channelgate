import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { withSessionBinding, selectSessionBinding, audienceSessionKey, mayForkNativeAudience } = await import("../src/gateway/session-audience.ts");
const { clearSession, getSession, saveSession, sessionGeneration, promoteFallbackSession, getSessionMap } = await import("../src/gateway/sessions.js");

test("private IDs, fallback receipts and stale writes stay scoped across concurrent turns and clear", async () => {
  const slug = "binding";
  const thread = "9430";
  const lane = (owner: string, run: () => Promise<unknown>) => withSessionBinding(() => {
    selectSessionBinding(slug, thread, { kind: "private", ownerId: owner }, false);
    return run();
  });
  const generation = sessionGeneration(slug, thread);
  await saveSession(slug, thread, "shared", "claude");
  await Promise.all(["Ada", "Lin"].map(owner => lane(owner, async () => {
    await saveSession(slug, thread + "::codex-fallback", owner, "codex");
    assert.ok(await promoteFallbackSession(slug, thread, "codex"));
    assert.equal(await getSession(slug, thread), owner);
  })));
  assert.deepEqual(await getSessionMap(slug), { [thread]: "shared" });
  const lin = audienceSessionKey(thread, { kind: "private", ownerId: "Lin" }, false);
  assert.equal(await getSession(slug, lin), "Lin");
  await clearSession(slug, thread);
  await lane("Lin", () => saveSession(slug, thread, "stale", "codex", generation));
  assert.equal(await getSession(slug, lin), null);
  assert.equal(await getSession(slug, thread), "");
});

test("native fork reads require the source audience of the current target", () => {
  const row = { runtime: JSON.stringify({ audience: "container-A" }) };
  assert.ok(mayForkNativeAudience([row], "container-A"));
  assert.equal(mayForkNativeAudience([row], "container-B"), false);
  assert.equal(mayForkNativeAudience([row], ""), false);
  assert.equal(mayForkNativeAudience([], "container-A"), false);
});
