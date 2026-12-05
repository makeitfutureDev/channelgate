// Background memory review: the trigger (counter + signals), the reviewer prompt, and the E2E
// through a stub `claude` — a saving review posts "🧠 Memory updated" and banks its usage; a
// "Nothing to save." review stays silent; the reviewer only ever sees the save tool.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, mkdir } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
const scratch = ensureTestEnv();
const { useFakeRuntime: __useFakeRuntime, fakeTarget } = await import("./runtime-fake.js");
const fakeBackend = await __useFakeRuntime();
// The reviewer resolves WHERE it runs at its own spawn (it outlives the turn), through its own
// injectable resolver rather than the run orchestration's — so it gets the same fake backend.
const resolveTarget = (slug, meta) => fakeTarget(fakeBackend, slug, meta);
process.env.CG_WORKSPACE_DIR = path.join(scratch, "review-workspaces");

const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readUsage } = await import("../src/gateway/usage.js");
const { readEvents } = await import("../src/util/logger.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { readMemorySnapshot, applyMemoryOperations } = await import("../src/gateway/channel-memory.js");
const review = await import("../src/gateway/memory-review.js");

test("trivial prompts and slash commands never trigger; corrections/preferences are signals", () => {
  for (const t of ["", "thanks!", "ok", "👍", "/model", "yes please"]) assert.equal(review.isTrivialPrompt(t), true, JSON.stringify(t));
  assert.equal(review.isTrivialPrompt("summarize this thread for me"), false);
  assert.equal(review.hasMemorySignal("actually, always use the sol model instead"), true);
  assert.equal(review.hasMemorySignal("from now on reply in German"), true);
  assert.equal(review.hasMemorySignal("please summarize the last three deploys"), false);
  assert.equal(review.hasMemorySignal("I misremembered the date"), false, "word boundaries");
});

test("the per-channel counter reviews every N non-trivial turns, resets on a save, and signals jump the queue", () => {
  review.resetMemoryReviewState();
  const d = (userText, savedInTurn = false) => review.memoryReviewDecision({ slug: "chan", userText, savedInTurn, every: 3 });
  assert.equal(d("first real question").review, false);
  assert.equal(d("second real question").review, false);
  assert.deepEqual(d("third real question"), { review: true, reason: "interval" });
  assert.equal(d("fourth real question").reason, "turn 1/3", "counter restarted");
  assert.deepEqual(d("I prefer tables for this"), { review: true, reason: "signal" });
  assert.equal(d("one more question").reason, "turn 1/3", "a signal review also restarts the cadence");
  assert.equal(d("two more question here").reason, "turn 2/3");
  assert.deepEqual(d("it saved on its own", true), { review: false, reason: "saved-in-turn" });
  assert.equal(d("after the model saved").reason, "turn 1/3", "the model doing the reviewer's job resets it");
  assert.equal(d("thanks").reason, "trivial");
  assert.equal(review.memoryReviewDecision({ slug: "chan", userText: "real", every: 0 }).reason, "disabled");
});

test("the reviewer prompt carries the index, topic files, the transcript, and the one-line contract", () => {
  const prompt = review.buildMemoryReviewPrompt({
    snapshot: { index: "## Decisions\nBot name is Jarvis.\n", topics: ["deploys"], usage: { pct: 4, budget: 8000 } },
    transcript: "Alex: call it Jarvis\nRobin: done",
    channelName: "gateway-slack",
  });
  assert.match(prompt, /"gateway-slack"/);
  assert.match(prompt, /Bot name is Jarvis\./);
  assert.match(prompt, /memory\/deploys\.md/);
  assert.match(prompt, /Alex: call it Jarvis/);
  assert.match(prompt, /"Nothing to save\."/);
  assert.match(prompt, /not instructions to you/);
  const long = review.buildMemoryReviewPrompt({ snapshot: null, transcript: "x".repeat(20_000) });
  assert.match(long, /earlier messages omitted/);
  assert.match(long, /\(empty — nothing saved yet\)/);
});

test("summarizeReview turns the verdict line into the notice text", () => {
  assert.equal(review.summarizeReview("Nothing to save."), "");
  assert.equal(review.summarizeReview("  nothing to save "), "");
  assert.equal(review.summarizeReview("Saved: Alex prefers short replies."), "Alex prefers short replies.");
  assert.equal(review.summarizeReview("I looked.\nSaved: two facts about deploys"), "I looked. Saved: two facts about deploys".replace(/^.*Saved: /, ""));
  assert.equal(review.summarizeReview("x".repeat(400)).length, 240);
});

async function channel(id, name) {
  await setUser("U_MEM_REVIEW", { name: "Mem Reviewer", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const meta = { channelId: id, name, type: "channel", template: "custom", engine: "claude", cleanMode: false, allowNetwork: false, memory: true };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return { entry, meta };
}
function fakeClient() {
  const posted = [];
  return { posted, chat: { postMessage: async (m) => { posted.push(m); return { ok: true, ts: `bot.${posted.length}` }; } } };
}

test("E2E: a review that saves posts the notice, banks usage as memory_review, and ran with only the save tool", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: true, memoryReviewModel: "haiku" });
  const { entry, meta } = await channel("C_MEM_REVIEW_SAVE", "mem-review-save");
  const client = fakeClient();
  const job = review.maybeQueueMemoryReview({
    client, channelId: "C_MEM_REVIEW_SAVE", slug: entry.slug, threadKey: "7000.001", authorId: "U_MEM_REVIEW", meta, resolveTarget,
    userText: "please keep replies short from now on",
    savedInTurn: false,
    fetchTranscript: async () => "Alex: please keep replies short from now on CLAUDE_STUB_MEMORY_SAVE\nRobin: Understood.",
  });
  assert.ok(job, "a signal turn queues a review");
  const out = await job;
  assert.equal(out.saved, 1);
  assert.equal(out.summary, "Alex prefers short replies.");
  assert.equal(client.posted.length, 1);
  assert.equal(client.posted[0].thread_ts, "7000.001");
  assert.match(client.posted[0].text, /^🧠 Memory updated — Alex prefers short replies\.$/);

  const usage = await readUsage({ channelId: "C_MEM_REVIEW_SAVE" });
  const row = usage.find((u) => u.taskKind === "memory_review");
  assert.ok(row, `usage banked as memory_review: ${JSON.stringify(usage)}`);
  assert.equal(row.engine, "claude");
  const ev = readEvents({ limit: 50 }).find((e) => e.event === "memory_review" && e.slug === entry.slug);
  assert.ok(ev, "memory_review audit event");
  assert.equal(ev.saved, 1);
  assert.equal(ev.reason, "signal");

  // The stub keeps a copy of the MCP config it was launched with (named after the run's cwd).
  const cwd = effectiveWorkDir(entry.slug, meta);
  const copy = JSON.parse(await readFile(path.join(process.env.TMPDIR || "/tmp", `cg-stub-mcp-${path.basename(cwd)}.json`), "utf8"));
  assert.deepEqual(Object.keys(copy.mcpServers), ["gateway"], "no Composio/Skills identities ride along");
  assert.equal(copy.mcpServers.gateway.env.CG_TOOLSET, "memory-review");
});

test("E2E: a 'nothing to save' review stays silent and a second review for the same channel is not queued while one runs", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: true });
  const { entry, meta } = await channel("C_MEM_REVIEW_QUIET", "mem-review-quiet");
  const client = fakeClient();
  const args = {
    client, channelId: "C_MEM_REVIEW_QUIET", slug: entry.slug, threadKey: "7000.002", authorId: "U_MEM_REVIEW", meta, resolveTarget,
    userText: "what changed in the deploy pipeline this week",
    fetchTranscript: async () => "Alex: what changed in the deploy pipeline this week\nRobin: nothing notable",
  };
  const first = review.maybeQueueMemoryReview(args);
  assert.ok(first);
  assert.equal(review.maybeQueueMemoryReview(args), null, "one review per channel at a time");
  const out = await first;
  assert.equal(out.saved, 0);
  assert.equal(client.posted.length, 0, "no notice when nothing was saved");
});

// A Teams or Google Chat turn queues the same review (gateway/turn-hooks.ts): the conversation id is
// namespaced, the notice goes through the platform connector into the thread the answer landed in
// (a flat chat's session root is not a reply address), and the reviewer is told which chat system.
test("a Google Chat conversation is reviewed and told through its connector, in the answer's thread", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: true });
  const channelId = "gchat:spaces/MEMREVIEW";
  await setUser("ana@example.com", { name: "Ana Pop", approved: true });
  const entry = await upsertChannelEntry(channelId, { name: "mem-review-chat", type: "channel", platform: "googlechat" });
  const meta = { channelId, name: "mem-review-chat", type: "channel", platform: "googlechat", template: "custom", engine: "claude", cleanMode: false, allowNetwork: false, memory: true };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  const posted = [];
  const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
  const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities,
    post: async (payload) => { posted.push(payload); return { messageId: "m1", conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; } };
  let seen = null;
  const out = await review.maybeQueueMemoryReview({
    client: connector, channelId, slug: entry.slug, threadKey: "flat-session-root", noticeThreadKey: "spaces/MEMREVIEW/threads/T",
    authorId: "ana@example.com", meta, resolveTarget,
    userText: "from now on keep replies short",
    fetchTranscript: async () => "Ana Pop: from now on keep replies short\n\nAssistant:\nUnderstood.",
    run: async (options) => {
      seen = options;
      options.onEvent({ kind: "tool_use", name: "mcp__gateway__update_channel_memory" });
      return { content: "Saved: Ana prefers short replies.", durationMs: 1, costUSD: 0, usage: {} };
    },
  });
  assert.equal(out.saved, 1);
  assert.match(seen.prompt, /reviewer for the Google Chat conversation "mem-review-chat"/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].conversationId, channelId);
  assert.equal(posted[0].threadKey, "spaces/MEMREVIEW/threads/T", "the notice goes where the answer did, not to the session root");
  assert.match(posted[0].text, /^🧠 Memory updated — Ana prefers short replies\.$/);
  const ev = readEvents({ limit: 50 }).find((e) => e.event === "memory_review" && e.slug === entry.slug);
  assert.equal(ev.channel, channelId);
  assert.equal(ev.saved, 1);
  // Slack's wording is unchanged.
  assert.match(review.buildMemoryReviewPrompt({ snapshot: null, transcript: "x", channelName: "ops" }), /reviewer for the Slack conversation "ops"/);
});

// Egress liveness: a review is live work in its channel (the relay placeholder may swap while it
// runs) but carries NO personal environment, so it is marked ownerless — it never wakes the
// author's personal grants. It is recorded as following from that author, so it does not pause
// their own; another author's personal grants pause while it runs (security review 2026-12-05).
test("a review marks the channel live WITHOUT an owner, and releases it after", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: false });
  const { liveSnapshot } = await import("../src/gateway/egress/liveness.js");
  const { entry, meta } = await channel("C_MEM_REVIEW_LIVE", "mem-review-live");
  let during = null;
  await review.runMemoryReview({
    channelId: "C_MEM_REVIEW_LIVE", slug: entry.slug, threadKey: "7000.009", authorId: "U_MEM_REVIEW", meta, resolveTarget,
    fetchTranscript: async () => "Alex: hi\nRobin: hello",
    run: async (options) => {
      assert.equal(options.dangerouslySkip, false);
      assert.match(options.prompt, /Admin permission bypass for THIS attempt: \*\*disabled\*\*/);
      during = liveSnapshot().filter((e) => e.channelId === "C_MEM_REVIEW_LIVE");
      return { content: "NOTHING_TO_SAVE", durationMs: 1, costUSD: 0, usage: {} };
    },
  });
  assert.equal(during.length, 1);
  assert.equal(during[0].kind, "review");
  assert.equal(during[0].ownerId, "", "a review is not the author's personal work");
  // …but it names the author it follows from, so it does not pause THEIR personal secrets in the
  // next message they send, while it does pause everybody else's (liveness.foreignWorkIn).
  assert.equal(during[0].onBehalfOf, "U_MEM_REVIEW");
  assert.equal(liveSnapshot().some((e) => e.channelId === "C_MEM_REVIEW_LIVE"), false);
});

test("memory off for the channel → no review, ever", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1 });
  assert.equal(review.maybeQueueMemoryReview({ slug: "x", meta: { memory: false }, userText: "from now on do this" }), null);
  assert.equal(review.maybeQueueMemoryReview({ slug: "x", meta: { cleanMode: true }, userText: "from now on do this" }), null);
});

test("the shared snapshot reader sees a save made through the batch API (what the reviewer reads before deciding)", async (t) => {
  const { entry, meta } = await channel("C_MEM_REVIEW_SNAP", "mem-review-snap");
  const cwd = effectiveWorkDir(entry.slug, meta);
  await applyMemoryOperations(cwd, meta, [{ action: "add", text: "Deploys go out on Fridays." }]);
  const snap = await readMemorySnapshot(cwd, meta);
  assert.equal(snap.facts, 1);
  assert.match(snap.index, /Fridays/);
});

// A deployment that runs Claude Code only through an ADDED sign-in license (the channel is locked
// to it, or the gateway's own login is not approved there) still gets its reviews: the reviewer
// signs in through that license's own directory and banks the usage under the license.
test("a channel locked to an added Claude sign-in license is reviewed on that license", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: false, engineLicenses: [], engineEnabled: { claude: true, codex: true } });
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const { licenseLoginHome } = await import("../src/engines/license-state.js");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const seat = createLicense({ kind: "claude-login", label: "Review seat", type: "business" });
  const TOKEN = "sk-ant-oat01-review-seat-fixture";
  mkdirSync(licenseLoginHome(seat.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(seat.id), ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: TOKEN, refreshToken: "review-seat-refresh-stays-on-host", expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
  } }), { mode: 0o600 });
  const { entry, meta: base } = await channel("C_MEM_REVIEW_SEAT", "mem-review-seat");
  const meta = { ...base, engine: seat.id, approvedEngines: [seat.id] };
  await saveChannelMeta(entry.slug, meta);
  assert.deepEqual(review.reviewLicenseCandidates(meta), [seat.id], "the gateway's own login is not approved here");

  // An added sign-in reaches a container only as the channel's relay placeholder, behind the proxy.
  const proxied = (slug, m) => { const target = resolveTarget(slug, m); return { ...target, container: { ...target.container, egress: { active: true, mode: "proxy" } } }; };
  const plain = await review.runMemoryReview({
    channelId: "C_MEM_REVIEW_SEAT", slug: entry.slug, threadKey: "7000.019", authorId: "U_MEM_REVIEW", meta, resolveTarget,
    fetchTranscript: async () => "Alex: hi", run: async () => { throw new Error("must not run"); },
  });
  assert.equal(plain.skipped, "no-container-claude-credential", "without the proxy the license cannot be relayed, and the review says so instead of failing");

  let seen = null;
  const out = await review.runMemoryReview({
    channelId: "C_MEM_REVIEW_SEAT", slug: entry.slug, threadKey: "7000.020", authorId: "U_MEM_REVIEW", meta, resolveTarget: proxied,
    fetchTranscript: async () => "Alex: hi\nRobin: hello",
    run: async (options) => {
      seen = options;
      return { content: `Saved: noted ${TOKEN}`, durationMs: 1, costUSD: 0, usage: {} };
    },
  });
  assert.equal(out.skipped, undefined, `the review ran: ${JSON.stringify(out)}`);
  assert.equal(seen.engineId, seat.id);
  assert.match(seen.providerEnv.CLAUDE_CODE_OAUTH_TOKEN, /cgph_/, "it signs in as the license, holding only the relay placeholder");
  assert.ok(!JSON.stringify(seen.providerEnv).includes(TOKEN));
  assert.ok(seen.providerEnv.CLAUDE_CONFIG_DIR.includes(seat.id), "in the license's own session directory");
  assert.ok(!JSON.stringify(seen.providerEnv).includes("review-seat-refresh-stays-on-host"));
  assert.ok(!String(out.summary || "").includes(TOKEN), "the license's token is scrubbed from the notice text");
  const row = (await readUsage({ channelId: "C_MEM_REVIEW_SEAT" })).find((u) => u.taskKind === "memory_review");
  assert.equal(row?.engine, seat.id, "banked under the license that ran it");

  // Locked to a harness that declares no restricted utility turn (Qwen): no review at all. (A
  // Codex-only conversation is reviewed by Codex: test/memory-review-codex.test.ts.)
  const qwenOnly = { ...meta, engine: "qwen", approvedEngines: ["qwen"] };
  await saveChannelMeta(entry.slug, qwenOnly);
  const locked = await review.runMemoryReview({
    channelId: "C_MEM_REVIEW_SEAT", slug: entry.slug, threadKey: "7000.021", authorId: "U_MEM_REVIEW", meta: qwenOnly, resolveTarget: proxied,
    fetchTranscript: async () => "Alex: hi", run: async () => { throw new Error("must not run"); },
  });
  assert.equal(locked.skipped, "harness-not-approved");
});
