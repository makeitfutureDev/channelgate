import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createSdkStagingResolver } = await import("../src/mcp/composio-staging.ts");
const { saveSettings } = await import("../src/config/settings.js");
const { register } = await import("../src/mcp/tools/file-sharing.js");
const { mkdirSync, writeFileSync } = await import("node:fs");
const path = await import("node:path");

const claims = {
  principalTrusted: true, authorId: "U_TEST", channelId: "C_TEST",
  composioSessions: [{ kind: "user", id: "user-test" }, { kind: "channel", id: "channel-test" }],
};
const ctx = (value = claims) => ({ verifyCapability: async () => ({ ok: true, claims: value }) });
function fixture(overrides = {}) {
  const calls = [];
  const resolve = createSdkStagingResolver({
    mode: () => "sdk", apiKey: () => "project-fixture", policy: () => ({}),
    entitlement: () => {}, otherPersonActive: () => false,
    client: (key) => ({ tools: { getRawComposioToolBySlug: async (slug) => {
      calls.push({ key, slug });
      return { toolkit: { slug: "outlook" } };
    } } }),
    ...overrides,
  });
  return { calls, resolve: (options = {}) => resolve({ identity: "user", tool: "OUTLOOK_CREATE_DRAFT", ctx: ctx(), ...options }) };
}

test("SDK staging resolves the project key for each signed identity", async () => {
  const { resolve, calls } = fixture();
  assert.deepEqual(await resolve(), { key: "project-fixture", source: "sdk-user", toolkit: "outlook" });
  assert.equal((await resolve({ identity: "agent" })).source, "sdk-agent");
  assert.equal(calls.length, 2);
});

test("SDK staging rejects absent, expired, withheld and untrusted identity grants", async () => {
  const cases = [
    { ctx: {} },
    { ctx: { verifyCapability: () => ({ ok: false }) } },
    { ctx: ctx({ ...claims, principalTrusted: false }) },
    { ctx: ctx({ ...claims, composioSessions: [] }) },
    { identity: "agent", ctx: ctx({ ...claims, composioSessions: [claims.composioSessions[0]] }) },
    { identity: "other" },
  ];
  const { resolve, calls } = fixture();
  for (const options of cases) await assert.rejects(resolve(options), /capability|authorized/);
  assert.equal(calls.length, 0, "no SDK request without a live signed identity");
});

test("SDK staging pauses personal scopes while another person works, but keeps shared scopes", async () => {
  const { resolve } = fixture({ otherPersonActive: (channel, author) => {
    assert.equal(channel, "C_TEST"); assert.equal(author, "U_TEST"); return true;
  } });
  await assert.rejects(resolve(), /paused/);
  assert.equal((await resolve({ identity: "agent" })).source, "sdk-agent");
});

test("SDK staging enforces mode, entitlement and configured key without legacy fallback", async () => {
  for (const overrides of [
    { mode: () => "personal" }, { apiKey: () => "" },
    { entitlement: () => { throw new Error("Enterprise license required"); } },
  ]) {
    const { resolve, calls } = fixture(overrides);
    await assert.rejects(resolve(), /SDK|Enterprise/);
    assert.equal(calls.length, 0);
  }
});

test("stdio personal staging uses the daemon's owner check and fails closed on an older daemon", async () => {
  const { withDaemonCapabilityLiveness } = await import("../src/mcp/gateway-server.js");
  const { resolve } = fixture({ otherPersonActive: () => false });
  for (const paused of [true, false, undefined]) {
    const verifyCapability = withDaemonCapabilityLiveness(() => ({ ok: true, claims }), {
      token: "fixture-capability", daemon: { available: () => true, call: async () => ({ ok: true, personalComposioPaused: paused }) },
    });
    const request = resolve({ ctx: { daemon: { mode: "http" }, verifyCapability } });
    if (paused === false) assert.equal((await request).source, "sdk-user");
    else await assert.rejects(request, paused ? /paused/ : /could not confirm/);
  }
});

test("SDK staging checks actual tool metadata against the allowed-app policy", async () => {
  const toolkit = "microsoft_teams";
  const client = () => ({ tools: { getRawComposioToolBySlug: async () => ({ toolkit: { slug: toolkit } }) } });
  const allowed = fixture({ client, policy: () => ({ allowedApps: [toolkit] }) });
  assert.equal((await allowed.resolve({ tool: "MICROSOFT_TEAMS_UPLOAD_FILE" })).toolkit, toolkit);
  for (const allowedApps of [[], ["outlook"]]) {
    await assert.rejects(fixture({ client, policy: () => ({ allowedApps }) }).resolve(), /not enabled/);
  }
  await assert.rejects(fixture({ policy: () => ({ allowedApps: "outlook" }) }).resolve(), /allowed apps/);
});

test("SDK metadata failures cannot return credential-bearing request details", async () => {
  const { resolve } = fixture({ client: () => { throw new Error("x-api-key: project-fixture"); } });
  await assert.rejects(resolve(), (error) => !error.message.includes("project-fixture") && /no file was uploaded/.test(error.message));
});

test("the staging handler uses the SDK key and a proven descriptor, never stale personal tokens", async () => {
  await saveSettings({ composioMode: "sdk", composioSdkApiKey: "project-fixture" });
  const root = path.join(process.env.CG_WORKSPACE_DIR, "slack", "sdk-staging");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "sample.txt"), "SDK attachment fixture");
  const handlers = new Map();
  const { resolve } = fixture();
  let uploaded = 0;
  register({ registerTool: (name, _schema, handler) => handlers.set(name, handler) }, {
    ...ctx(), createdBy: "U_TEST", channelId: "C_TEST", slug: "sdk-staging",
    text: (value) => value, loadMeta: async () => ({ composioToken: "stale-channel-token" }),
    resolveSdkStaging: resolve,
    stageFile: async ({ apiKey, handle, absolutePath, toolkitSlug }) => {
      uploaded++;
      assert.equal(apiKey, "project-fixture"); assert.equal(toolkitSlug, "outlook");
      assert.equal(absolutePath, undefined);
      assert.equal(await handle.readFile("utf8"), "SDK attachment fixture");
      return { file: { name: "sample.txt", mimetype: "text/plain", s3key: "sdk/fixture" }, bytes: 22, route: "rest", tool: "OUTLOOK_CREATE_DRAFT" };
    },
  });
  const handler = handlers.get("stage_file_for_composio");
  try {
    const reply = await handler({ identity: "user", tool: "OUTLOOK_CREATE_DRAFT", path: "sample.txt" });
    assert.match(reply, /configured SDK project/);
    assert.match(reply, /sdk\/fixture/);
    assert.ok(!reply.includes("project-fixture"));
    assert.equal(uploaded, 1);
    assert.match(await handler({ identity: "user", tool: "OUTLOOK_CREATE_DRAFT", path: "../outside.txt" }), /^Staging refused:/);
    assert.equal(uploaded, 1);
  } finally {
    await saveSettings({ composioMode: "personal", composioSdkApiKey: "" });
  }
});
