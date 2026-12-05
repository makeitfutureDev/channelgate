import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { startApiRun, listApiJobs } = await load("../src/gateway/api-runs.js");
const { createRunsRouter } = await load("../src/web/routes/runs.js");
const { createSettingsRouter } = await load("../src/web/routes/settings.js");
const { readEvents } = await load("../src/util/logger.js");
const { isAdminEvent } = await load("../public/admin-events.js");
const events = () => readEvents({ limit: 500 }).filter((e: { event: string }) => e.event === "api_run_refused");

async function serve(router: ReturnType<typeof express.Router>, fn: (post: (route: string, body?: unknown) => Promise<Response>) => Promise<void>) {
  const app = express();
  app.use(express.json(), router);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    await fn((route, body = {}) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

test("disconnected keyed Run API trigger has one visible audit refusal without request content", async () => {
  const channelId = "C_API_AUDIT";
  const entry = await upsertChannelEntry(channelId, { name: "api-audit", type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", platform: "slack", template: "custom", engine: "claude" });
  const before = events().length;
  await serve(createRunsRouter(), async (post) => {
    const response = await post("/", { channel: channelId, message: "PRIVATE_MESSAGE_AUDIT_SENTINEL", conversationKey: "PRIVATE_CONVERSATION_KEY", author: "SPOOFED_AUTHOR", file: { dataBase64: "PRIVATE_FILE_BYTES", name: "PRIVATE_FILE_NAME" } });
    assert.equal(response.status, 503);
    const rows = events();
    assert.equal(rows.length, before + 1);
    const row = rows[0];
    assert.equal(row.code, 503);
    assert.match(row.reason, /Slack must be connected/);
    assert.equal(row.channel, channelId);
    assert.equal(row.slug, entry.slug);
    assert.equal(row.author, "api", "request attribution is not the authenticated principal");
    assert.equal(row.conversationKey, true);
    assert.equal(isAdminEvent(row), true);
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE_|SPOOFED_AUTHOR/);
  });
  assert.equal(listApiJobs({ limit: 200 }).some((job: { channelId: string }) => job.channelId === channelId), false);
});

test("early validation refusals are audited once under the verified principal", async () => {
  const before = events().length;
  const privateValue = "PRIVATE_MODEL_SENTINEL";
  const refused = await startApiRun({ message: "PRIVATE_REQUEST", harness: privateValue, conversationKey: undefined, author: "SPOOFED_AUTHOR", principal: { createdBy: "U_AUDIT", channelId: "C_API_AUDIT" } });
  assert.equal(refused.ok, false);
  assert.equal(events().length, before + 1);
  assert.equal(events()[0].author, "U_AUDIT");
  assert.equal(events()[0].conversationKey, false);
  assert.doesNotMatch(JSON.stringify(events()[0]), /PRIVATE_|SPOOFED_AUTHOR/);
  const empty = await startApiRun({});
  assert.equal(empty.ok, false);
  assert.equal(events().length, before + 2);
});

test("Slack admin disconnect/reconnect audits the same platform lifecycle shape", async () => {
  saveSettings({ slackBotToken: "xoxb-test-audit", slackAppToken: "xapp-test-audit", slackSigningSecret: "audit-signing-fixture" });
  let status = "connected";
  const snapshot = () => ({ status, connected: status === "connected" });
  const slack = { snapshot, disconnect: async () => { status = "disconnected"; return snapshot(); }, connect: async () => { status = "connected"; return snapshot(); } };
  await serve(createSettingsRouter({ slack, transports: { googlechat: { disconnect: async () => ({ status: "disconnected", connected: false }) } } }), async (post) => {
    for (const [route, event, platform, expectedStatus] of [
      ["/slack/disconnect", "platform_disconnect", "slack", "disconnected"],
      ["/slack/reconnect", "platform_connect", "slack", "connected"],
      ["/platforms/googlechat/disconnect", "platform_disconnect", "googlechat", "disconnected"],
    ]) {
      const before = readEvents({ limit: 500 }).length;
      assert.equal((await post(route!)).status, 200);
      const rows = readEvents({ limit: 500 });
      assert.equal(rows.length, before + 1);
      assert.equal(rows[0].event, event);
      assert.equal(rows[0].platform, platform);
      assert.equal(rows[0].status, expectedStatus);
      assert.equal(isAdminEvent(rows[0]), true);
    }
  });
});


test("engine/model policy, principal authorization and channel gates all reach the audit boundary", async () => {
  const { patchChannelMeta } = await load("../src/config/store.js");
  const { ENGINE_IDS } = await load("../src/engines/registry.js");
  const { confirmSlackMembership, invalidateSlackMembership } = await load("../src/gateway/channel-membership.js");
  saveSettings({ engine: "claude", engineEnabled: Object.fromEntries(ENGINE_IDS.map((id: string) => [id, true])), engineFallback: false });
  const channelId = "C_API_AUDIT";
  const entry = await upsertChannelEntry(channelId, { name: "api-audit", type: "channel" });
  const attempt = async (extra: Record<string, unknown>, code: number, pattern: RegExp) => {
    const before = events().length;
    const result = await startApiRun({ message: "PRIVATE_AUDIT_PAYLOAD", channel: channelId, driver: () => assert.fail("must never start"), ...extra });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(events().length, before + 1);
    assert.match(events()[0].reason, pattern);
    assert.doesNotMatch(JSON.stringify(events()[0]), /PRIVATE_AUDIT_PAYLOAD/);
    assert.equal(events()[0].channel, channelId);
  };
  await attempt({ principal: { createdBy: "U_UNAPPROVED", channelId } }, 403, /no longer authorized/);
  await patchChannelMeta(entry.slug, { approvedEngines: ["codex"] });
  await attempt({ harness: "claude" }, 403, /approved/);
  await patchChannelMeta(entry.slug, { approvedEngines: null });
  await attempt({ harness: "claude", model: "PRIVATE_INVALID_MODEL" }, 400, /model/);
  invalidateSlackMembership();
  try { await attempt({}, 503, /membership/); } finally { confirmSlackMembership(channelId); }
});

test("audit reason drops echoed input, attachment errors, credentials and oversized diagnostics", async () => {
  const { apiRefusalReason } = await import("../src/gateway/api-run-audit.ts");
  const message = "private payload";
  const file = { name: "private-filename", dataBase64: "private-file-bytes" };
  const reason = apiRefusalReason(`Refused ${message} ${file.name} ${file.dataBase64} Bearer secret-fixture-value https://example.com/private?token=hidden ` + "z".repeat(800), { message, file });
  assert.ok(reason.length <= 500);
  assert.doesNotMatch(reason, /private payload|private-filename|private-file-bytes|secret-fixture-value|example.com|hidden/);
  assert.doesNotMatch(apiRefusalReason("Refused private payload Bearer secret-fixture-value", { message: "private payload Bearer secret-fixture-value" }), /private payload|secret-fixture-value/, "a credential inside a message cannot leave message prose in the audit");
  assert.doesNotMatch(apiRefusalReason("Rejected Bearer secret-fixture-value", { message: "Bearer" }), /secret-fixture-value/, "request substitution cannot break credential-pattern redaction");
  assert.equal(apiRefusalReason("File could not be saved: upstream secret", {}), "File could not be saved.");
});
