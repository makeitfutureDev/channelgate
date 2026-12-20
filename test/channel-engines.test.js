import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, testLicenseEnv, clearTestLicense } from "./helpers.js";

ensureTestEnv();
const root = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(root, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const { useFakeRuntime, fakeTarget } = await import("./runtime-fake.js");
const backend = await useFakeRuntime();
const policy = await import("../src/gateway/channel-engines.js");
const { ENGINE_IDS, isLicenseTemplate } = await import("../src/engines/registry.js");
const { setUser, upsertChannelEntry, saveChannelMeta, patchChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { setThreadEngine, setThreadRuntimeOverrides } = await import("../src/gateway/thread-engine.js");
const { saveSession, getSession } = await import("../src/gateway/sessions.js");
const { runMemoryReview } = await import("../src/gateway/memory-review.js");
const { modelWizardEngineBlocks } = await import("../src/slack/model-wizard.js");
const { startApiRun } = await import("../src/gateway/api-runs.js");

let counter = 0;
async function channel(engine = "claude", approvedEngines = [engine]) {
  testLicenseEnv({ tier: "enterprise" });
  saveSettings({ licenseKey: "", engine: "claude", engineFallback: true, engineEnabled: Object.fromEntries(ENGINE_IDS.map(id => [id, true])), composioMode: "personal" });
  resetEngineCooldowns();
  await setUser("U_APPROVAL", { name: "Harness policy test", approved: true });
  const channelId = `D_APPROVAL_${++counter}`;
  const entry = await upsertChannelEntry(channelId, { name: `approval-${counter}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, template: "custom", engine, approvedEngines, cleanMode: true, allowNetwork: false });
  return { channelId, entry };
}
const run = (f, extra = {}) => runMessage({ channelId: f.channelId, authorId: "U_APPROVAL", threadKey: "thread", text: "hello", origin: "slack_foreground", preferCold: true, ...extra });

test("policy accepts registry harnesses, rejects invalid/empty lists, and preserves restrictions after downgrade", () => {
  // Every registered license; a license-only template's bare id runs nothing and is refused below.
  const licenses = ENGINE_IDS.filter((id) => !isLicenseTemplate(id));
  assert.deepEqual(policy.normalizeApprovedEngines([...licenses, licenses[0]]), licenses);
  assert.equal(policy.normalizeApprovedEngines(null), null);
  for (const invalid of [[], ["missing"], "claude", [null], ["Claude"]]) assert.throws(() => policy.normalizeApprovedEngines(invalid), /nonempty list/);
  assert.throws(() => policy.assertApprovedEnginesUpdate({}, ["claude"], { enterprise: false }), { statusCode: 403 });
  assert.deepEqual(policy.assertApprovedEnginesUpdate({ approvedEngines: ["claude"] }, ["claude"], { enterprise: false }), ["claude"]);
  assert.throws(() => policy.assertApprovedEnginesUpdate({ approvedEngines: ["claude"] }, null, { enterprise: false }), /Enterprise/);
  assert.equal(policy.isChannelEngineApproved({ approvedEngines: [] }, "claude"), false);
  assert.equal(policy.isChannelEngineApproved({ approvedEngines: ["claude", "removed"] }, "claude"), false);
  assert.equal(policy.isChannelEngineApproved({}, "missing"), false);
});

test("thread selection refuses an unapproved harness and preserves the existing runtime triple", async () => {
  const f = await channel();
  await assert.rejects(setThreadEngine(f.entry.slug, "thread", "codex"), /not approved for this conversation/);
  assert.throws(() => setThreadRuntimeOverrides(f.entry.slug, "thread", { engine: "codex", model: "gpt-6-sol" }), /not approved for this conversation/);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM thread_overrides WHERE slug = ?").get(f.entry.slug).n, 0);
  const buttons = JSON.stringify(modelWizardEngineBlocks({ meta: await getChannelMeta(f.entry.slug), scope: "thread", threadTs: "thread" }));
  assert.match(buttons, /cg_mw_engine_claude/);
  assert.doesNotMatch(buttons, /cg_mw_engine_codex/);
});

test("explicit API overrides and stale sessions/pins are refused before any managed harness starts", async () => {
  const f = await channel();
  const before = backend.calls.spawn.length;
  for (const origin of ["slack_foreground", "schedule", "background_agent", "api_foreground"]) {
    const out = await run(f, { origin, overrides: { engine: "codex" } });
    assert.equal(out.channelEngineRefused, true, origin);
    assert.match(out.content, /^Codex is not approved for this conversation\. Approved here: Claude\./, origin);
    assert.equal(out.cwd, "");
    assert.equal(out.costUSD, 0);
  }
  await saveSession(f.entry.slug, "thread", "old-unapproved-session", "codex");
  assert.equal((await run(f)).channelEngineRefused, true);
  getDb().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES (?, 'stale', 'engine', 'codex')").run(f.entry.slug);
  assert.equal((await run(f, { threadKey: "stale" })).channelEngineRefused, true);
  assert.equal(backend.calls.spawn.length, before);
  const response = await startApiRun({ channel: f.channelId, message: "hello", engine: "codex" });
  assert.equal(response.code, 403);
  assert.match(response.error, /not approved for this conversation/);
});

test("automatic failover runs only when the other harness is approved, in either direction", async () => {
  for (const [engine, other, trigger] of [["claude", "codex", "CLAUDE_STUB_LIMIT_FAIL_SAFE"], ["codex", "claude", "CODEX_STUB_LIMIT_FAIL_SAFE"]]) {
    const f = await channel(engine);
    const before = backend.calls.spawn.length;
    await assert.rejects(run(f, { text: trigger }), /limit|usage/i);
    assert.equal(backend.calls.spawn.slice(before).some(call => call.cmd === other), false);
    await patchChannelMeta(f.entry.slug, { approvedEngines: [engine, other] });
    resetEngineCooldowns();
    const allowed = await run(f, { threadKey: "allowed", text: trigger });
    assert.equal(allowed.engine, other);
  }
});

test("policy is re-read after runtime preparation and before the adapter can launch", async () => {
  const f = await channel();
  const original = backend.ensureUp;
  const before = backend.calls.spawn.length;
  backend.ensureUp = async (...args) => {
    const result = await original(...args);
    await patchChannelMeta(f.entry.slug, { approvedEngines: ["codex"], engine: "codex" });
    return result;
  };
  let result;
  try { result = await run(f); }
  finally { backend.ensureUp = original; }
  // The admission's own refusal result, not a thrown failure (run.ts, run-attempts/revoked-harness.ts).
  assert.equal(result.channelEngineRefused, true);
  assert.equal(result.engineRefused, true);
  assert.equal(result.engineStarted, false);
  assert.match(String(result.content), /^Claude is not approved for this conversation\. Approved here: Codex\./);
  assert.equal(backend.calls.spawn.length, before);
  assert.equal(await getSession(f.entry.slug, "thread"), null, "refused queued turn leaves no minted session");
});

test("a channel's approved harnesses remain enforced when Enterprise is lost", async () => {
  const f = await channel();
  clearTestLicense();
  assert.equal((await run(f, { overrides: { engine: "codex" } })).channelEngineRefused, true);
  await assert.rejects(patchChannelMeta(f.entry.slug, { approvedEngines: null }), /Enterprise/);
  await patchChannelMeta(f.entry.slug, { name: "renamed" });
  assert.deepEqual((await getChannelMeta(f.entry.slug)).approvedEngines, ["claude"]);
});

test("memory reviews obey current policy, including revocation during runtime preparation", async () => {
  // Approved for a harness that declares no restricted utility turn (Qwen): nothing reviews here.
  const f = await channel("qwen");
  const args = { channelId: f.channelId, slug: f.entry.slug, authorId: "U_APPROVAL", threadKey: "review-thread", meta: { approvedEngines: null }, fetchTranscript: async () => "Remember this preference", resolveTarget: (slug, meta) => fakeTarget(backend, slug, meta), run: async () => { throw new Error("unapproved reviewer ran"); } };
  assert.deepEqual(await runMemoryReview(args), { skipped: "harness-not-approved", saved: 0 });
  await patchChannelMeta(f.entry.slug, { approvedEngines: ["claude", "codex"] });
  const original = backend.ensureUp;
  backend.ensureUp = async (...params) => {
    const result = await original(...params);
    await patchChannelMeta(f.entry.slug, { approvedEngines: ["codex"] });
    return result;
  };
  try { assert.deepEqual(await runMemoryReview(args), { skipped: "harness-not-approved", saved: 0 }); }
  finally { backend.ensureUp = original; }
});


test("a disabled but explicitly requested unapproved harness is refused, never substituted", async () => {
  const f = await channel();
  saveSettings({ engineEnabled: { claude: true, codex: false } });
  const before = backend.calls.spawn.length;
  const out = await run(f, { overrides: { engine: "codex" } });
  assert.equal(out.channelEngineRefused, true);
  assert.equal(out.engine, "codex");
  assert.equal(backend.calls.spawn.length, before);
});

test("fallback approval revoked while its context is prepared prevents the fallback launch", async () => {
  const f = await channel("claude", ["claude", "codex"]);
  const before = backend.calls.spawn.length;
  await assert.rejects(run(f, {
    text: "CLAUDE_STUB_LIMIT_FAIL_SAFE",
    getFallbackContext: async () => {
      await patchChannelMeta(f.entry.slug, { approvedEngines: ["claude"] });
      return "Previous conversation";
    },
  }));
  assert.equal(backend.calls.spawn.slice(before).some(call => call.cmd === "codex"), false);
});

test("metadata writes cannot bypass entitlement, remove a saved restriction, or select a disallowed engine", async () => {
  const f = await channel();
  await assert.rejects(patchChannelMeta(f.entry.slug, { engine: "codex" }), /not approved for this conversation/);
  await assert.rejects(patchChannelMeta(f.entry.slug, { codexAuthSource: "channel" }), /not approved for this conversation/);
  clearTestLicense();
  await assert.rejects(saveChannelMeta(f.entry.slug, { approvedEngines: ["claude", "codex"] }), /Enterprise/);
  await saveChannelMeta(f.entry.slug, { name: "saved without policy" });
  assert.deepEqual((await getChannelMeta(f.entry.slug)).approvedEngines, ["claude"]);
});


test("clearing a channel default never hands the channel to an inherited harness its policy leaves out", async () => {
  // channel() makes Claude the gateway default, so a cleared default inherits Claude.
  const f = await channel("codex", ["harness:codex"]);
  for (const clear of [{ engine: "" }, { engine: "", licensePool: "", model: "", effort: "" }]) {
    await assert.rejects(patchChannelMeta(f.entry.slug, clear), /Claude is not approved for this conversation/);
  }
  const meta = await getChannelMeta(f.entry.slug);
  await assert.rejects(saveChannelMeta(f.entry.slug, { ...meta, engine: "" }), /not approved for this conversation/);
  assert.equal((await getChannelMeta(f.entry.slug)).engine, "codex");
  // A policy that approves the inherited harness, or no policy at all ("all"), lets it clear.
  await patchChannelMeta(f.entry.slug, { approvedEngines: ["harness:codex", "harness:claude"] });
  await patchChannelMeta(f.entry.slug, { engine: "" });
  assert.equal((await getChannelMeta(f.entry.slug)).engine, "");
  const open = await channel("codex", null);
  await patchChannelMeta(open.entry.slug, { engine: "" });
  assert.equal((await getChannelMeta(open.entry.slug)).engine, "");
  // A channel ALREADY on an unapproved inherited harness keeps saving its other settings; its
  // turns stay refused by run.js until someone picks an approved harness.
  const stuck = await channel("", ["harness:codex"]);
  await patchChannelMeta(stuck.entry.slug, { name: "still-saves" });
  assert.equal((await run(stuck)).channelEngineRefused, true);
  // A stored retired harness id (opencode) already runs the gateway default, so saving the
  // channel (which strips the retired id) changes nothing and is not refused.
  const retired = await channel("codex", ["harness:codex", "harness:claude"]);
  const row = getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(retired.entry.slug);
  getDb().prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(JSON.stringify({ ...JSON.parse(row.data), engine: "opencode", approvedEngines: ["harness:codex"] }), retired.entry.slug);
  await saveChannelMeta(retired.entry.slug, { ...(await getChannelMeta(retired.entry.slug)), name: "retired-saves" });
  assert.equal((await getChannelMeta(retired.entry.slug)).name, "retired-saves");
});

test("a cooldown fallback that starts and fails is not treated as a turn with no engine launch", async () => {
  const f = await channel("claude", ["claude", "codex"]);
  const first = await run(f, { text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" });
  assert.equal(first.engine, "codex");
  const before = backend.calls.spawn.length;
  await assert.rejects(run(f, { threadKey: "cooldown-failure", text: "CODEX_STUB_LIMIT_FAIL_SAFE" }), /limit|usage/i);
  const spawned = backend.calls.spawn.slice(before);
  assert.equal(spawned.some(call => call.cmd === "claude"), false, "cooldown bypassed the primary");
  assert.equal(spawned.some(call => call.cmd === "codex"), true, "the approved fallback actually started");
  assert.ok(await getSession(f.entry.slug, "cooldown-failure"), "a launched turn is not swept as an unused session");
});

// HARNESS-APPROVALS-AUTOMATION-01: a revocation that lands BETWEEN two attempts of a transient
// retry in place. The first attempt spawned and failed with a replay-safe provider outage; while
// the retry pauses, the conversation's approval moves to Codex only. The retry re-checks the
// policy at its own start (run-attempts/attempt.ts runAttempt) and must not spawn Claude again.
test("approval revoked between two attempts of a transient retry prevents the second launch", async () => {
  const f = await channel("claude", ["claude", "codex"]);
  const saved = { delay: process.env.CG_TRANSIENT_RETRY_DELAY_MS, attempts: process.env.CG_TRANSIENT_RETRY_ATTEMPTS };
  process.env.CG_TRANSIENT_RETRY_DELAY_MS = "300";
  delete process.env.CG_TRANSIENT_RETRY_ATTEMPTS;
  const before = backend.calls.spawn.length;
  let revoked = null;
  let outcome;
  try {
    outcome = await run(f, {
      text: "CLAUDE_STUB_TRANSIENT_TWICE",
      onEvent: (event) => {
        // The retry's announced pause: the first attempt has failed, the second has not started.
        if (!revoked && event?.kind === "notice" && /retrying in/.test(String(event.text))) {
          revoked = patchChannelMeta(f.entry.slug, { approvedEngines: ["codex"], engine: "codex" });
        }
      },
    }).then((result) => ({ result }), (error) => ({ error }));
    await revoked;
  } finally {
    if (saved.delay === undefined) delete process.env.CG_TRANSIENT_RETRY_DELAY_MS; else process.env.CG_TRANSIENT_RETRY_DELAY_MS = saved.delay;
    if (saved.attempts !== undefined) process.env.CG_TRANSIENT_RETRY_ATTEMPTS = saved.attempts;
  }
  assert.ok(revoked, "the retry announced its pause, so the revocation landed between the attempts");
  const spawned = backend.calls.spawn.slice(before).map(call => call.cmd);
  assert.deepEqual(spawned.filter(cmd => cmd === "claude"), ["claude"], `Claude launched once, never for the retry: ${JSON.stringify(spawned)}`);
  assert.deepEqual(spawned, ["claude"], "nothing else launched either: the refusal is the turn's answer, not a takeover");
  assert.ok(outcome.result, `the turn ends with the admission's refusal: ${outcome.error?.message}`);
  assert.equal(outcome.result.channelEngineRefused, true);
  assert.match(String(outcome.result.content), /^Claude is not approved for this conversation\. Approved here: Codex\./);
});

// HARNESS-APPROVALS-AUTOMATION-01: a memory review that is QUEUED (reviews run one at a time,
// daemon-wide) and still waiting for the one ahead of it when the conversation's approval is
// revoked never launches. A conversation queued the same way and left alone does launch, so the
// queue itself is not what stops the first one.
test("a memory review waiting in the queue when its harness approval is revoked never launches", async () => {
  const { maybeQueueMemoryReview, resetMemoryReviewState } = await import("../src/gateway/memory-review.js");
  resetMemoryReviewState();
  saveSettings({ memoryReviewEvery: 5 });
  const memoryChannel = async () => {
    const f = await channel("claude", ["claude", "codex"]);
    await patchChannelMeta(f.entry.slug, { cleanMode: false, memory: true });
    return f;
  };
  const ahead = await memoryChannel();
  const revokedHere = await memoryChannel();
  const leftAlone = await memoryChannel();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const launched = [];
  const transcriptRead = [];
  const queue = (f, name, fetchTranscript) => maybeQueueMemoryReview({
    channelId: f.channelId, slug: f.entry.slug, authorId: "U_APPROVAL", threadKey: "review-queue",
    meta: { channelId: f.channelId, cleanMode: false, memory: true }, userText: "Remember that reports go out on Fridays",
    fetchTranscript, resolveTarget: (slug, meta) => fakeTarget(backend, slug, meta),
    run: async () => { launched.push(name); return { content: "Nothing new to save.", usage: { input_tokens: 10, output_tokens: 2 }, durationMs: 1, costUSD: 0 }; },
  });
  try {
    // The review ahead holds the daemon-wide queue until the gate opens (and then has nothing to review).
    const first = queue(ahead, "ahead", async () => { await gate; return ""; });
    const waiting = queue(revokedHere, "revoked", async () => { transcriptRead.push("revoked"); return "Remember that reports go out on Fridays"; });
    const control = queue(leftAlone, "control", async () => { transcriptRead.push("control"); return "Remember that reports go out on Fridays"; });
    assert.ok(first && waiting && control, "all three reviews were queued");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(transcriptRead, [], "the two behind are still waiting for the one ahead");
    await patchChannelMeta(revokedHere.entry.slug, { approvedEngines: ["qwen"], engine: "qwen" });
    release();
    assert.deepEqual(await first, { skipped: "no-transcript", saved: 0 });
    assert.deepEqual(await waiting, { skipped: "harness-not-approved", saved: 0 }, "the revoked conversation's review is skipped");
    const controlled = await control;
    assert.equal(controlled.error, undefined, `the control review ran: ${controlled.error}`);
    assert.deepEqual(launched, ["control"], "only the conversation that kept its approval launched a reviewer");
  } finally {
    release();
    saveSettings({ memoryReviewEvery: 0 });
    resetMemoryReviewState();
  }
});
