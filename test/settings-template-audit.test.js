import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const settings = await import("../src/config/settings.js");
const { createAdminRouter } = await import("../src/web/routes/admin.js");
const { createAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { readEvents } = await import("../src/util/logger.js");

const account = createAdminAccount("template-audit");
let cookie;
createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, account);
const slack = {
  snapshot: () => ({ status: "disconnected", connected: false }),
  connect: async () => { throw new Error("fixture reconnect failure"); },
};
const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack }));
app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
const server = await new Promise((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const events = () => readEvents({ limit: 1000 }).filter((row) => row.event === "conversation_template_changed");
const put = async (body, sessionCookie = cookie) => {
  const response = await fetch(`${base}/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...(sessionCookie ? { cookie: sessionCookie } : {}) },
    body: JSON.stringify({ connectSlack: false, ...body }),
  });
  return { status: response.status, body: await response.json() };
};

test("channel template saves and restores audit changed field names with the verified administrator", async () => {
  const original = settings.getChannelTemplate();
  const changed = { ...original, allowNetwork: !original.allowNetwork, autoMode: !original.autoMode };
  const start = events().length;
  for (const template of [changed, original]) {
    const saved = await put({
      channelTemplate: { ...template, secretFixture: "never-audit-body-values" },
      actor: "forged-actor", accountId: "forged-account",
      settingsVersion: settings.getSettingsVersion(),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(settings.getChannelTemplate(), template);
    const { ts, ...event } = events()[0];
    assert.ok(Date.parse(ts));
    assert.deepEqual(event, {
      event: "conversation_template_changed", template: "channel", keys: ["allowNetwork", "autoMode"],
      actor: `admin:${account.id}`, author: `admin:${account.id}`, source: "admin-ui",
    });
  }
  assert.equal(events().length, start + 2, "one event for each committed mutation, including restoration");
});

test("each changed DM role is identified and an untouched role emits nothing", async () => {
  const original = settings.getDmTemplates();
  const user = { ...original.user, cleanMode: !original.user.cleanMode };
  const admin = { ...original.admin, autoMode: !original.admin.autoMode };
  const start = events().length;
  assert.equal((await put({ dmTemplates: { user } })).status, 200);
  assert.deepEqual(settings.getDmTemplates(), { user, admin: original.admin });
  assert.equal(events().length, start + 1);
  assert.equal(events()[0].template, "user");
  assert.deepEqual(events()[0].keys, ["cleanMode"]);
  assert.equal((await put({ dmTemplates: { user: original.user, admin } })).status, 200);
  assert.equal(events().length, start + 3);
  assert.deepEqual(events().slice(0, 2).map(({ template, keys }) => ({ template, keys })), [
    { template: "admin", keys: ["autoMode"] }, { template: "user", keys: ["cleanMode"] },
  ]);
});

test("no-op, unrelated, invalid and stale saves do not claim a template change", async () => {
  const start = events().length;
  const channelTemplate = settings.getChannelTemplate();
  assert.equal((await put({ channelTemplate, dmTemplates: settings.getDmTemplates() })).status, 200);
  assert.equal((await put({ sessionKeepalive: "17m", actor: "forged" })).status, 200);
  assert.equal((await put({ channelTemplate: { ...channelTemplate, effort: "invalid-fixture-effort" } })).status, 400);
  assert.equal((await put({
    channelTemplate: { ...channelTemplate, allowNetwork: !channelTemplate.allowNetwork },
    settingsVersion: String(Number(settings.getSettingsVersion()) - 1),
  })).status, 409);
  assert.deepEqual(settings.getChannelTemplate(), channelTemplate);
  assert.equal(events().length, start);
});

test("a template committed before a later reconnect failure remains audited without logging values", async () => {
  const original = settings.getChannelTemplate();
  const channelTemplate = { ...original, cleanMode: !original.cleanMode };
  const start = events().length;
  const saved = await put({
    channelTemplate, connectSlack: true,
    slackBotToken: "xoxb-template-audit-fixture", slackAppToken: "xapp-template-audit-fixture",
    slackSigningSecret: "template-audit-signing-fixture",
  });
  assert.equal(saved.status, 500);
  assert.match(saved.body.error, /fixture reconnect failure/);
  assert.deepEqual(settings.getChannelTemplate(), channelTemplate);
  assert.equal(events().length, start + 1);
  assert.deepEqual(events()[0].keys, ["cleanMode"]);
  assert.doesNotMatch(JSON.stringify(events()), /xoxb-|xapp-|never-audit-body-values|forged/);
});

test("local-open or legacy shared-admin saves use the established admin-ui principal", async () => {
  const channelTemplate = settings.getChannelTemplate();
  const start = events().length;
  assert.equal((await put({ channelTemplate: { ...channelTemplate, cleanMode: !channelTemplate.cleanMode } }, "")).status, 200);
  assert.equal(events().length, start + 1);
  assert.equal(events()[0].actor, "admin-ui");
  assert.equal(events()[0].author, "admin-ui");
});
