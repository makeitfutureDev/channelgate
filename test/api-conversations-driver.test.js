// Cross the queue/session and HTTP seams with the real API driver and a fake container backend.
// A reused external conversation must resume the first turn after waiting in Slack's own queue.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const root = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(root, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "conversation-driver-workspaces");

const { upsertChannelEntry, saveChannelMeta, patchChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setRuntimeResolver } = await import("../src/gateway/run.js");
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { startApiRun, getApiJob } = await import("../src/gateway/api-runs.js");
const { createRunsRouter } = await import("../src/web/routes/runs.js");
const { setThreadEffort, getThreadEffort } = await import("../src/gateway/thread-engine.js");
const { runQueue } = await import("../src/slack/message-lifecycle.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

let sequence = 0;
async function fixture(engine = "claude", { isDM = false } = {}) {
  saveSettings({ engine, engineEnabled: { claude: true, codex: true }, engineFallback: false, memoryReviewEvery: 0, composioMode: "personal" });
  const id = `C_API_CONV_DRIVER_${++sequence}`;
  const name = `api-conv-driver-${sequence}`;
  const entry = await upsertChannelEntry(id, { name, type: isDM ? "im" : "channel", isDM });
  const meta = { channelId: id, name, type: isDM ? "im" : "channel", isDM, platform: "slack", template: "custom", engine, allowedMcps: [] };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
  const posts = [];
  const client = {
    chatStream: (input) => {
      const record = { channel: input.channel, thread_ts: input.thread_ts, text: "" };
      let posted = false;
      const append = async (payload = {}) => {
        record.text += payload.markdown_text || "";
        for (const chunk of payload.chunks || []) record.text += chunk.markdown_text || "";
        if (!posted) { posted = true; posts.push(record); }
        return { ok: true, ts: `1700000000.${String(posts.length + 100_000).padStart(6, "0")}` };
      };
      return { append, stop: append };
    },
    chat: {
      postMessage: async (input) => { posts.push(input); return { ok: true, ts: `1700000000.${String(posts.length).padStart(6, "0")}`, channel: input.channel }; },
      update: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
      getPermalink: async ({ channel, message_ts }) => ({ ok: true, permalink: `https://example.slack.com/archives/${channel}/p${message_ts.replace(".", "")}` }),
    },
    conversations: { history: async ({ oldest }) => ({ ok: true, messages: [{ ts: oldest }] }) },
    users: { list: async () => ({ members: [] }) },
    assistant: { threads: { setStatus: async () => ({ ok: true }), setTitle: async () => ({ ok: true }) } },
    agent: { sessions: { setStatus: async () => ({ ok: true }) } },
  };
  const slack = { snapshot: () => ({ connected: true, teamId: "T_CONV_DRIVER" }), getClient: () => client };
  return { id, entry, posts, slack, client };
}

async function waitFor(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail("Expected condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function settled(id) {
  await waitFor(() => !["running", "queued"].includes(getApiJob(id)?.status));
  return getApiJob(id);
}
test.afterEach(() => setRuntimeResolver(null));

for (const engine of ["claude", "codex"]) {
  test(`${engine}: real API replies use only the verified owner's preference and never tag in DMs`, async () => {
    const owner = `U_API_MENTIONS_${engine.toUpperCase()}`;
    const other = `U_API_MENTIONS_OTHER_${engine.toUpperCase()}`;
    await setUser(owner, { name: "Mention owner", approved: true, replyMentions: true });
    await setUser(other, { name: "Other author", approved: true, replyMentions: false });
    const backend = createFakeRuntimeBackend();
    setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
    for (const scenario of ["owner-on", "owner-off", "attributed-owner", "unknown-author", "dm-owner-on"]) {
      const f = await fixture(engine, { isDM: scenario === "dm-owner-on" });
      await patchChannelMeta(f.entry.slug, { access: "approved" });
      await setUser(owner, { replyMentions: scenario !== "owner-off" });
      // Model ChatStreamer's stable message identity, so successful finalization does not use
      // its recovery fallback. Every answer below crosses the real API driver and engine runner.
      const stream = f.client.chatStream;
      f.client.chatStream = (input) => ({ ...stream(input), ts: "1700000000.900000" });
      const trusted = scenario.startsWith("owner-") || scenario === "dm-owner-on";
      const principal = trusted ? { channelId: f.id, slug: f.entry.slug, createdBy: owner, tokenId: "fixture-channel-token" } : null;
      const started = await startApiRun({
        message: "Reply with the short fixture answer",
        channel: f.id,
        author: scenario === "unknown-author" ? "U_UNKNOWN_ATTRIBUTION" : trusted ? other : owner,
        principal,
        slack: f.slack,
        queueMemoryReview: () => null,
      });
      assert.equal(started.ok, true, scenario);
      const job = await settled(started.jobId);
      assert.equal(job.status, "completed", `${scenario}: ${job.error || ""}`);
      assert.equal(job.engine, engine);
      const replies = f.posts.filter((post) => post.thread_ts === started.threadTs && /(?:Stub engine|Codex stub) reply/.test(post.text || ""));
      assert.ok(replies.length, `${scenario}: the engine answer was delivered`);
      const answer = replies.map((post) => post.text).join("\n");
      assert.equal(answer.split(`<@${owner}>`).length - 1, scenario === "owner-on" ? 1 : 0, scenario);
      assert.ok(!answer.includes(`<@${other}>`), "caller attribution cannot replace the verified owner");
      assert.ok(!answer.includes("<@U_UNKNOWN_ATTRIBUTION>"), "unknown attribution cannot opt in");
    }
    assert.equal(backend.calls.spawn.length, 5);
  });
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: an API run streams only to a real Slack user and posts classically otherwise`, async () => {
    const owner = `U_API_STREAM_OWNER_${engine.toUpperCase()}`;
    await setUser(owner, { name: "Stream owner", approved: true });
    const backend = createFakeRuntimeBackend();
    setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
    for (const scenario of ["api-principal", "caller-named", "channel-token"]) {
      const f = await fixture(engine);
      await patchChannelMeta(f.entry.slug, { access: "approved" });
      const streams = [];
      const stream = f.client.chatStream;
      f.client.chatStream = (input) => { streams.push(input); return { ...stream(input), ts: "1700000000.900000" }; };
      const principal = scenario === "channel-token" ? { channelId: f.id, slug: f.entry.slug, createdBy: owner, tokenId: "fixture-channel-token" } : null;
      const started = await startApiRun({
        message: "Reply with the short fixture answer",
        channel: f.id,
        author: scenario === "caller-named" ? "billing-bot" : "",
        principal,
        slack: f.slack,
        queueMemoryReview: () => null,
      });
      assert.equal(started.ok, true, scenario);
      const job = await settled(started.jobId);
      assert.equal(job.status, "completed", `${scenario}: ${job.error || ""}`);
      const replies = f.posts.filter((post) => post.thread_ts === started.threadTs && /(?:Stub engine|Codex stub) reply/.test(post.text || ""));
      assert.ok(replies.length, `${scenario}: the engine answer was delivered`);
      if (scenario === "channel-token") {
        assert.ok(streams.length, "a channel token's run streams to its creator");
        assert.ok(streams.every((input) => input.recipient_user_id === owner), "the recipient is the token's creator");
      } else {
        // Slack refuses a stream whose recipient is not a Slack user; none may be attempted.
        assert.equal(streams.length, 0, `${scenario}: no chat.startStream without a Slack recipient`);
      }
    }
  });
}

test("simultaneous conversation events queue on one Slack thread and resume the first session", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  const ensureUp = backend.ensureUp.bind(backend);
  let release;
  const firstStartGate = new Promise((resolve) => { release = resolve; });
  let warming = false;
  backend.ensureUp = async (...args) => {
    if (!warming) { warming = true; await firstStartGate; }
    return ensureUp(...args);
  };
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));

  let a;
  let b;
  let firstJobId;
  try {
    [a, b] = await Promise.all([
      startApiRun({ message: "First external event", channel: f.id, conversationKey: "gmail:driver", slack: f.slack, queueMemoryReview: () => null }),
      startApiRun({ message: "Second external event", channel: f.id, conversationKey: "gmail:driver", slack: f.slack, queueMemoryReview: () => null }),
    ]);
    assert.ok(a.ok && b.ok);
    assert.equal(a.threadTs, b.threadTs);
    assert.equal(a.sessionId, null);
    assert.equal(b.sessionId, null);
    const runKey = `${f.entry.slug}::${a.threadTs}`;
    await waitFor(() => warming);
    assert.equal(runQueue.activeHandle(runKey)?.api, true);
    firstJobId = runQueue.activeHandle(runKey).runId.endsWith(a.jobId) ? a.jobId : b.jobId;
    assert.equal(runQueue.hasRun(runKey, `${runKey}::api:${a.jobId}`), true);
    assert.equal(runQueue.hasRun(runKey, `${runKey}::api:${b.jobId}`), true, "the follow-up is waiting in the same queue");
    assert.deepEqual([getApiJob(a.jobId).status, getApiJob(b.jobId).status].sort(), ["queued", "running"], "the API distinguishes the waiting event from the active turn");
    assert.equal(backend.calls.spawn.length, 0, "queued follow-up cannot spawn while the first is blocked");
  } finally { release(); }

  const [first, second] = await Promise.all([settled(firstJobId), settled(firstJobId === a.jobId ? b.jobId : a.jobId)]);
  assert.equal(first.status, "completed", first.error || "");
  assert.equal(second.status, "completed", second.error || "");
  assert.equal(backend.calls.spawn.length, 2);
  assert.ok(backend.calls.spawn[0].args.includes("--session-id"), "the first event starts a fresh session");
  assert.ok(backend.calls.spawn[1].args.includes("-r"), "the queued event resumes the session at execution time");
  assert.equal(backend.calls.spawn[1].args[backend.calls.spawn[1].args.indexOf("-r") + 1], first.sessionId);
  assert.match(second.result.content, /resume=yes/);
  assert.equal(second.sessionId, first.sessionId);
  assert.ok(second.resumeCommand.includes(second.sessionId));
  assert.equal(runQueue.activeHandle(`${f.entry.slug}::${a.threadTs}`), null);
  assert.equal(f.posts.filter((p) => !p.thread_ts).length, 1);
  assert.ok(f.posts.filter((p) => p.thread_ts === a.threadTs && /Stub engine reply/.test(p.text)).length >= 2, "both answers land in the reused thread");
});

test("POST and GET routes expose the same persistent thread fields and distinguish event deduplication", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const app = express();
  app.use("/api/runs", createRunsRouter({ slack: f.slack }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/runs`;
  const post = (body) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const input = { message: "A routed external event", channel: f.id, conversationKey: "gmail:http", idempotencyKey: `route-event-${f.id}` };
    const response = await post(input);
    assert.equal(response.status, 202);
    const first = await response.json();
    assert.equal(first.conversationKey, input.conversationKey);
    assert.equal(first.threadReused, false);
    assert.equal(first.slackThread, true);
    assert.ok(first.threadTs);
    assert.match(first.threadPermalink, /\/archives\//);
    await settled(first.jobId);
    const retry = await post(input);
    assert.equal(retry.status, 200);
    const duplicate = await retry.json();
    assert.equal(duplicate.jobId, first.jobId);
    assert.equal(duplicate.reused, true);
    assert.equal(duplicate.threadReused, false);

    const nextResponse = await post({ ...input, message: "Next routed event", idempotencyKey: `${input.idempotencyKey}-2` });
    assert.equal(nextResponse.status, 202);
    const next = await nextResponse.json();
    assert.equal(next.threadTs, first.threadTs);
    assert.equal(next.threadReused, true);
    assert.equal(next.reused, false);
    await settled(next.jobId);
    const detail = await (await fetch(`${base}/${next.jobId}`)).json();
    const listing = await (await fetch(base)).json();
    const listed = listing.jobs.find((job) => job.jobId === next.jobId);
    for (const job of [detail, listed]) {
      for (const field of ["conversationKey", "threadTs", "threadReused", "threadPermalink"]) assert.equal(job[field], next[field], field);
      assert.equal(job.status, "completed");
      assert.ok(job.sessionId);
      assert.ok(job.resumeCommand.includes(job.sessionId));
    }
    const invalid = await post({ ...input, conversationKey: "" });
    assert.equal(invalid.status, 400, "the HTTP route passes conversationKey validation through");
    assert.equal(backend.calls.spawn.length, 2, "the duplicate and invalid request spawn no engine");
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("a keyed Codex conversation resumes the provider-minted session on its next event", async () => {
  const f = await fixture("codex");
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const input = { channel: f.id, conversationKey: "gmail:codex-continuity", slack: f.slack, queueMemoryReview: () => null };

  const a = await startApiRun({ ...input, message: "First event for Codex" });
  assert.equal(a.ok, true);
  assert.equal(a.sessionId, null, "admission cannot guess the provider's native thread identity");
  const first = await settled(a.jobId);
  assert.equal(first.status, "completed", first.error || "");
  assert.equal(first.engine, "codex", "engine fallback is disabled so Claude cannot satisfy this test");
  assert.equal(first.sessionId, "codex-stub-session", "thread.started supplies the actual native session identity");
  assert.match(first.result.content, /Codex stub reply; resume=no/);

  const b = await startApiRun({ ...input, message: "Second event for Codex" });
  assert.equal(b.ok, true);
  assert.equal(b.threadTs, a.threadTs);
  assert.equal(b.threadReused, true);
  assert.equal(b.sessionId, null);
  const second = await settled(b.jobId);
  assert.equal(second.status, "completed", second.error || "");
  assert.equal(second.engine, "codex");
  assert.equal(second.sessionId, first.sessionId);
  assert.match(second.result.content, /Codex stub reply; resume=yes/);
  assert.ok(second.resumeCommand.includes(first.sessionId));
  assert.equal(backend.calls.spawn.length, 2);
  assert.equal(backend.calls.spawn[0].args.includes("resume"), false);
  const resumed = backend.calls.spawn[1].args;
  assert.ok(resumed.includes("exec") && resumed.includes("resume"));
  assert.equal(resumed[resumed.indexOf("resume") + 1], first.sessionId, "the second CLI receives exec resume with the first completed native session id");
  assert.equal(f.posts.filter((p) => !p.thread_ts).length, 1);
  const replies = f.posts.filter((p) => p.thread_ts === a.threadTs && /Codex stub reply/.test(p.text));
  assert.ok(replies.some((p) => /resume=no/.test(p.text)));
  assert.ok(replies.some((p) => /resume=yes/.test(p.text)), "both Codex results are delivered in the same Slack thread");
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: API model and mode overrides preserve a reused conversation's effort pin`, async () => {
    const f = await fixture(engine);
    const model = engine === "claude" ? "sonnet" : "gpt-5.6-sol";
    await patchChannelMeta(f.entry.slug, { model, effort: "low" });
    const backend = createFakeRuntimeBackend();
    setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
    const input = { channel: f.id, conversationKey: "effort:inheritance", slack: f.slack, queueMemoryReview: () => null };
    const first = await startApiRun({ ...input, message: "Start this conversation" });
    assert.equal(first.ok, true);
    assert.equal((await settled(first.jobId)).status, "completed");
    await setThreadEffort(f.entry.slug, first.threadTs, "high");
    const cases = [
      { model }, { mode: "read" }, { engine }, { model, effort: null },
      { model, effort: "" }, { model, effort: "medium" }, {},
    ];
    for (const overrides of cases) {
      const next = await startApiRun({ ...input, ...overrides, message: "Continue with this request's settings" });
      assert.equal(next.ok, true);
      assert.equal(next.threadTs, first.threadTs);
      const job = await settled(next.jobId);
      assert.equal(job.status, "completed", job.error || "");
      const expected = overrides.effort || "high";
      const call = backend.calls.spawn.at(-1);
      if (engine === "claude") assert.equal(call.args[call.args.indexOf("--effort") + 1], expected);
      else assert.ok(call.args.includes(`model_reasoning_effort="${expected}"`));
      assert.equal(await getThreadEffort(f.entry.slug, first.threadTs), "high", "per-request overrides never mutate the thread pin");
    }
  });
}

// QA CAP-API-CONTROLS-01: an API run in a real chat thread, stopped from that thread or over HTTP,
// at each side of the moment its answer is claimed (gateway/thread-turn-queue.ts claimFinish).
const { stopRunsInChannel } = await import("../src/slack/message-pipeline.js");
const { stopApiRun } = await import("../src/gateway/api-runs.js");
const { ALREADY_FINISHED } = await import("../src/gateway/thread-turn-queue.ts");
const answerPosts = (f, thread) => f.posts.filter((p) => p.thread_ts === thread && /Stub engine reply/.test(p.text || ""));

test("a thread stop between the engine's result and the API run's answer wins: Stopped, and no answer follows it", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  let thread = "";
  let stopping = null;
  const acquireLease = backend.acquireLease.bind(backend);
  backend.acquireLease = (target, lease) => {
    const held = acquireLease(target, lease);
    // Released as the turn closes: after the engine's final result, before the run claims it.
    return { ...held, release() {
      held.release();
      if (!stopping && lease?.kind === "run" && thread) stopping = stopRunsInChannel(f.client, f.id, f.entry.slug, "U_RACE", thread);
    } };
  };
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const started = await startApiRun({ message: "say done", channel: f.id, slack: f.slack, queueMemoryReview: () => null });
  thread = started.threadTs;
  const job = await settled(started.jobId);
  assert.equal(await stopping, 1, "the stop was answered as a stop");
  assert.equal(job.status, "stopped");
  assert.equal(job.result, null);
  assert.ok(f.posts.some((p) => p.thread_ts === thread && /🛑 Stopped\./.test(p.text || "")));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(answerPosts(f, thread), [], "no answer is posted after Stopped");
});

test("a thread stop while the API run's answer is being posted stops nothing and says the run finished", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  let stopping = null;
  const post = f.client.chat.postMessage;
  f.client.chat.postMessage = async (input) => {
    if (!stopping && /Stub engine reply/.test(input.text || "")) stopping = stopRunsInChannel(f.client, f.id, f.entry.slug, "U_RACE", input.thread_ts);
    return post(input);
  };
  const started = await startApiRun({ message: "say done", channel: f.id, slack: f.slack, queueMemoryReview: () => null });
  const job = await settled(started.jobId);
  assert.ok(stopping, "the stop arrived while the answer was being posted");
  assert.equal(await stopping, 0, "nothing was stopped");
  assert.equal(job.status, "completed");
  assert.equal(answerPosts(f, started.threadTs).length, 1, "the answer arrived");
  const texts = f.posts.filter((p) => p.thread_ts === started.threadTs).map((p) => p.text || "");
  assert.ok(texts.includes(ALREADY_FINISHED), "the thread is told the run had already finished");
  assert.equal(texts.some((text) => /🛑 Stopped/.test(text)), false, "never Stopped beside a delivered answer");
  assert.equal(stopApiRun(started.jobId).code, 409, "the HTTP stop agrees: the run is over");
});

test("an HTTP stop of an API run waiting for its thread gives its place up at once", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  const ensureUp = backend.ensureUp.bind(backend);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let warming = false;
  backend.ensureUp = async (...args) => {
    if (!warming) { warming = true; await gate; }
    return ensureUp(...args);
  };
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  try {
    const [a, b] = await Promise.all([
      startApiRun({ message: "First event", channel: f.id, conversationKey: "gmail:stop-queued", slack: f.slack, queueMemoryReview: () => null }),
      startApiRun({ message: "Second event", channel: f.id, conversationKey: "gmail:stop-queued", slack: f.slack, queueMemoryReview: () => null }),
    ]);
    const runKey = `${f.entry.slug}::${a.threadTs}`;
    await waitFor(() => warming);
    const waiting = getApiJob(a.jobId).status === "queued" ? a : b;
    assert.deepEqual(stopApiRun(waiting.jobId), { ok: true, jobId: waiting.jobId, status: "stopping" });
    const stopped = await settled(waiting.jobId);
    assert.equal(stopped.status, "stopped", "stopped while the turn ahead of it still runs");
    assert.equal(runQueue.hasRun(runKey, `${runKey}::api:${waiting.jobId}`), false, "its place in the thread is given up");
  } finally { release(); }
});
