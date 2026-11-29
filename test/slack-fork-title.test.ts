import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createForkThread } = await import("../src/slack/fork-thread.js");
const { resetAgentSessionsMode } = await import("../src/slack/agent-sessions.js");
const { getSlackThread } = await import("../src/gateway/slack-threads.js");
const { pendingForkThreads } = await import("../src/slack/fork-state.js");
const { getThreadEngine } = await import("../src/gateway/thread-engine.js");

type Payload = Record<string, unknown>;
let serial = 0;

function fixture(mode: "native" | "legacy" | "refused" = "native") {
  resetAgentSessionsMode();
  const n = ++serial;
  const channelId = `C_TITLE_${n}`, slug = `fork-title-${n}`, forkKey = `2000.${n}`;
  const title = "↪️ Fork User Fork: Explore another approach";
  const nativeTitleSent = "↪️ Fork User Fork - Explore another approach";
  let exists = false, nativeTitle = "", titleAtRequest = "", engineAtRequest = "";
  const calls: Array<{ method: string; payload: Payload; guarded: boolean }> = [];
  const posted: Payload[] = [];
  const error = (code: string) => Object.assign(new Error(code), { data: { error: code } });
  const client = {
    chat: {
      postMessage: async (payload: Payload) => {
        posted.push(payload);
        if (payload.thread_ts) {
          titleAtRequest = nativeTitle;
          engineAtRequest = await getThreadEngine(slug, forkKey) || "";
        }
        return { ok: true, ts: payload.thread_ts ? `2001.${n}` : forkKey };
      },
    },
    apiCall: async (method: string, payload: Payload) => {
      calls.push({ method, payload, guarded: pendingForkThreads.has(`${slug}::${forkKey}`) });
      if (mode === "refused") throw error("not_authorized");
      if (mode === "legacy" && method.startsWith("agents.")) throw error("unknown_method");
      if (method === "agents.sessions.setStatus") {
        await new Promise(resolve => setImmediate(resolve));
        exists = true;
      }
      if (method === "agents.sessions.rename" || method === "assistant.threads.setTitle") {
        if (mode === "native" && !exists) throw error("session_not_found");
        // Live Slack refuses a session title carrying ":" (and most other ASCII punctuation).
        if (method === "agents.sessions.rename" && /[:;#<>&/?=*|]/.test(String(payload.title))) throw error("invalid_name");
        await new Promise(resolve => setImmediate(resolve));
        nativeTitle = String(payload.title);
      }
      return { ok: true };
    },
  };
  const create = (engine: string) => createForkThread(client, {
    channelId, slug, sourceThreadTs: "1000.001", authorId: "UFORK", botUserId: "UBOT",
    title: "Explore another approach", activityTitle: title, sourceUrl: "https://slack.test/source",
    engine, model: "", effort: "", clean: false,
  });
  return { create, calls, posted, channelId, slug, forkKey, title, nativeTitleSent, titleAtRequest: () => titleAtRequest, engineAtRequest: () => engineAtRequest };
}

for (const engine of ["claude", "codex"]) {
  test(`${engine} channel fork creates its Slack session before awaiting the child title`, async () => {
    const f = fixture();
    try {
      const result = await f.create(engine);
      assert.equal(result.forkKey, f.forkKey);
      assert.equal(f.titleAtRequest(), f.nativeTitleSent, "the remote title is accepted before posting the opening request");
      assert.equal(f.engineAtRequest(), engine, "inherited settings are ready before posting the opening request");
      assert.ok(f.calls.every(call => call.guarded), "human follow-ups stay guarded throughout Slack initialization");
      assert.equal(getSlackThread(f.channelId, f.forkKey)?.title, f.title);
      const created = f.calls.findIndex(call => call.method === "agents.sessions.setStatus");
      const renamed = f.calls.findIndex(call => call.method === "agents.sessions.rename");
      assert.ok(created >= 0 && renamed > created, "rename needs an existing session, even in a regular channel");
      assert.equal(f.calls[created].payload.status, "active", "an idle new root must not display a running Stop button");
      assert.equal(f.calls[created].payload.thread_ts, f.forkKey);
      assert.equal(f.calls[renamed].payload.channel_id, f.channelId);
      assert.equal(f.calls.filter(call => call.method === "agents.sessions.rename").length, 1, "the accepted form is sent first, never a doomed colon title");
    } finally {
      pendingForkThreads.delete(`${f.slug}::${f.forkKey}`);
    }
  });
}

test("fork naming retains the legacy bridge when native sessions are unavailable", async () => {
  const f = fixture("legacy");
  try {
    await f.create("claude");
    assert.equal(f.titleAtRequest(), f.nativeTitleSent);
    assert.ok(f.calls.some(call => call.method === "assistant.threads.setTitle"));
  } finally {
    pendingForkThreads.delete(`${f.slug}::${f.forkKey}`);
  }
});

test("a refused native title does not duplicate or prevent the fork request", async () => {
  const f = fixture("refused");
  try {
    const result = await f.create("codex");
    assert.equal(result.forkKey, f.forkKey);
    assert.equal(f.posted.filter(message => !message.thread_ts).length, 1);
    assert.equal(f.posted.filter(message => message.thread_ts === f.forkKey).length, 1);
    assert.equal(f.titleAtRequest(), "");
    assert.equal(getSlackThread(f.channelId, f.forkKey)?.title, f.title);
  } finally {
    pendingForkThreads.delete(`${f.slug}::${f.forkKey}`);
  }
});
