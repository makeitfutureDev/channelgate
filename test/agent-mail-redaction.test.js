import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { AgentMail, getAgentMessage } = await import("../src/gateway/agent-mail.js");
const { getDb } = await import("../src/db/index.js");
const { setUser } = await import("../src/config/store.js");
const { patchOrgEnv } = await import("../src/config/scoped-env.js");
const { setThreadSettings } = await import("../src/gateway/thread-settings.js");

const REQUESTER = "U_MAIL_REDACTION";
const secret = (value, exposure = "hidden") => ({ provider: "local", value, exposure });

function fixture(platform) {
  const source = { channelId: platform === "slack" ? "C_MAIL_SOURCE" : "gchat:spaces/MAILSOURCE", slug: "mail-source", name: "Source", type: "channel" };
  const target = { channelId: platform === "slack" ? "C_MAIL_TARGET" : "gchat:spaces/MAILTARGET", slug: "mail-target", name: "Target", type: "channel" };
  const threadKey = platform === "slack" ? "1700000000.000100" : "spaces/MAILSOURCE/threads/home";
  const metas = new Map([source, target].map((entry) => [entry.slug, { channelId: entry.channelId, access: "approved", env: {} }]));
  const posts = [];
  const runs = [];
  const deliveries = [];
  const client = {
    platform,
    capabilities: { richCards: platform === "slack" ? "block-kit" : false },
    threadFor: (key) => key,
    async post(payload) {
      posts.push(payload);
      return { messageId: "1700000000.000200", threadKey: "spaces/MAILTARGET/threads/answer" };
    },
  };
  const mail = new AgentMail({
    loadChannels: async () => [source, target],
    loadEntry: async (id) => [source, target].find((entry) => entry.channelId === id),
    loadMeta: async (slug) => metas.get(slug),
    loadUser: async () => ({ approved: true, name: "Requester" }),
    checkMembership: async () => ({ inSource: true, inTarget: true, target: { type: "channel" } }),
    resolveClient: () => client,
    runner: async (args) => {
      runs.push(args);
      return { content: "A harmless answer.", engine: "codex" };
    },
    deliver: async (_client, payload) => { deliveries.push(payload); },
    progress: async () => null,
    setStatus: async () => true,
  });
  const send = (message) => mail.send({ channelId: source.channelId, slug: source.slug, createdBy: REQUESTER, threadKey, to: target.channelId, message });
  const settle = async (id) => {
    for (let i = 0; i < 4000; i += 1) {
      if (["delivered", "failed", "refused"].includes(getAgentMessage(id)?.status)) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(getAgentMessage(id)?.status, "delivered");
  };
  return { mail, source, target, threadKey, metas, posts, runs, deliveries, send, settle };
}

test.beforeEach(async () => {
  getDb().exec("DELETE FROM agent_messages; DELETE FROM thread_overrides");
  await setUser(REQUESTER, { approved: true, env: {} });
});

for (const platform of ["slack", "googlechat"]) {
  test(`${platform}: source/requester/thread secrets are redacted before storage, target post and target prompt`, async () => {
    const f = fixture(platform);
    // Generated fixture values, unrelated to any live QA marker or credential.
    const values = ["fixture-source-hidden-7788", "fixture-personal-hidden-4455", "fixture-org-hidden-6622", "fixture-thread-hidden-9911"];
    f.metas.get(f.source.slug).env = { MAIL_KEY: secret(values[0]), PUBLIC_URL: secret("https://public.example.test", "readable") };
    // Same name in all three scopes: even overridden hidden values must stay protected.
    await setUser(REQUESTER, { env: { MAIL_KEY: secret(values[1]) } });
    patchOrgEnv({ set: { name: "MAIL_KEY", value: values[2], exposure: "hidden" } });
    setThreadSettings(f.source.slug, f.threadKey, "secrets", { env: { MAIL_KEY: { ...secret(values[3]), hosts: ["api.example.test"] } } });
    try {
      const message = `Keep this context: ${values.join(" / ")} https://public.example.test`;
      const sent = await f.send(message);
      const stored = getAgentMessage(sent.id);
      assert.equal(stored.message, "Keep this context: [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED] https://public.example.test");
      await f.settle(sent.id);
      const record = getAgentMessage(sent.id);
      assert.equal(record.messages[0].text, stored.message);
      const opener = f.posts.find((p) => p.conversationId === f.target.channelId && !p.threadKey);
      assert.ok(opener?.text.includes("[REDACTED]"));
      const targetRun = f.runs.find((run) => run.origin === "agent_message");
      assert.ok(targetRun?.text.includes(stored.message));
      const persisted = getDb().prepare("SELECT data FROM agent_messages WHERE id = ?").get(sent.id).data;
      for (const value of values) {
        assert.equal(persisted.includes(value), false, "stored mail contains a source secret");
        assert.equal(JSON.stringify(f.posts).includes(value), false, "posted mail contains a source secret");
        assert.equal(JSON.stringify(f.runs).includes(value), false, "a recipient prompt contains a source secret");
      }
      assert.ok(opener.text.includes("https://public.example.test"), "readable variables retain their output policy");
      assert.deepEqual(f.metas.get(f.target.slug).env, {}, "the target does not need a copy of the source secrets");
    } finally {
      patchOrgEnv({ remove: "MAIL_KEY" });
    }
  });

  test(`${platform}: explicit continuation redacts newly configured source secrets before its transcript, post and prompt`, async () => {
    const f = fixture(platform);
    const sent = await f.send("Initial harmless question.");
    await f.settle(sent.id);
    const value = "fixture-rotated-source-hidden-5533";
    f.metas.get(f.source.slug).env = { MAIL_KEY: secret(value) };
    const continued = await f.mail.requestContinue({ channelId: f.source.channelId, threadKey: f.threadKey, createdBy: REQUESTER, message: `Follow up with ${value}.` });
    assert.equal(continued.mode, "sent");
    await f.settle(sent.id);
    const record = getAgentMessage(sent.id);
    assert.equal(record.messages[2].text, "Follow up with [REDACTED].");
    assert.equal(JSON.stringify(record).includes(value), false);
    assert.equal(JSON.stringify(f.deliveries).includes(value), false);
    assert.equal(JSON.stringify(f.runs).includes(value), false);
    assert.ok(f.runs.filter((run) => run.origin === "agent_message")[1].text.includes("Follow up with [REDACTED]."));
  });

  test(`${platform}: a source secret resolution failure sends and stores nothing`, async () => {
    const f = fixture(platform);
    f.metas.get(f.source.slug).env = { MAIL_KEY: { provider: "unavailable-provider", ref: "fixture-ref" } };
    await assert.rejects(f.send("Question with private context."), /cannot resolve/);
    assert.equal(getDb().prepare("SELECT count(*) AS n FROM agent_messages").get().n, 0);
    assert.equal(f.posts.length, 0);
    assert.equal(f.runs.length, 0);
  });

  test(`${platform}: parallel sends retain the in-flight guard while resolving source secrets`, async () => {
    const f = fixture(platform);
    const results = await Promise.allSettled([f.send("First question."), f.send("Second question.")]);
    const accepted = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(accepted.length, 1);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.code, "in_flight");
    await f.settle(accepted[0].value.id);
    assert.equal(getDb().prepare("SELECT count(*) AS n FROM agent_messages").get().n, 1);
  });
}
