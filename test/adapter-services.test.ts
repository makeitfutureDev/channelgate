// The adapter services of the platform contract (src/platforms/contract.js ADAPTER_SERVICES) and
// the one door the core reaches them through (src/platforms/registry.js platformService):
//   • a listed service that is present must be callable, and a capability-paired service exists
//     exactly when its capability is above its least value (or, for a service that names one
//     `value`, exactly when the capability holds that value) — each mismatch fails validation;
//   • platformService hands back the adapter's own bound function, refuses a chat system without
//     the service with status 501, and never substitutes Slack's;
//   • the two predicates that used `adapter.workspaceAccess` to mean "not Slack" (share_file's
//     native card controls, the private settings page) keep their three-adapter truth tables now
//     that Slack offers the service too. The OLD column below was recorded from the old expression
//     before the change.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { ADAPTER_SERVICES, CAPABILITY_SPEC, validatePlatformAdapter } = await import("../src/platforms/contract.js");
const { PLATFORM_IDS, platformFor, platformService } = await import("../src/platforms/registry.js");
const { register } = await import("../src/mcp/tools/teams-native.js");
const settingsPage = await import("../src/web/conversation-settings.js");
const { createConversationSettingsRouter, resetConversationSettingsStateForTests } = settingsPage;
const createConversationSettingsGrantUrl = settingsPage.createConversationSettingsGrantUrl as (grant: Record<string, string>) => string;
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const store = await import("../src/config/store.js");

const probe = (extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) => ({
  id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "t", status: "scaffold",
  conversationKinds: ["channel"], formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null,
  health: async () => ({ ready: false, detail: "" }), capabilities, ...extra,
});
const FORMS = { buttons: true, richCards: "cards-v2", questionForms: true };

test("the service table is closed, frozen and names real capability keys", () => {
  assert.ok(Object.isFrozen(ADAPTER_SERVICES));
  assert.deepEqual(Object.keys(ADAPTER_SERVICES).sort(), ["adminRouter", "codeChannels", "deleteThreadMessages", "health", "postQuestionForm", "workspaceAccess"]);
  for (const [name, entry] of Object.entries(ADAPTER_SERVICES) as [string, { capability: string | null; value?: string; purpose: string }][]) {
    assert.ok(Object.isFrozen(entry), name);
    assert.ok(entry.capability === null || Object.hasOwn(CAPABILITY_SPEC, entry.capability), name);
    if (entry.value !== undefined) assert.ok(entry.capability && (CAPABILITY_SPEC as Record<string, { values?: string[] }>)[entry.capability].values?.includes(entry.value), name);
    assert.match(entry.purpose, /^[a-z]/, name);
  }
  assert.equal(ADAPTER_SERVICES.postQuestionForm.capability, "questionForms");
  assert.deepEqual([ADAPTER_SERVICES.codeChannels.capability, ADAPTER_SERVICES.codeChannels.value], ["codeChannels", "native"]);
});

test("validation fails closed for each service mismatch", () => {
  assert.ok(validatePlatformAdapter(probe()), "no services and no paired capability is a valid adapter");
  assert.throws(() => validatePlatformAdapter(probe({ workspaceAccess: "yes" })), /workspaceAccess must be a function when declared/);
  assert.throws(() => validatePlatformAdapter(probe({ postQuestionForm: {} })), /postQuestionForm must be a function when declared/);
  assert.throws(() => validatePlatformAdapter(probe({ health: "ok" })), /missing health\(\)/);
  assert.throws(() => validatePlatformAdapter(probe({ postQuestionForm: async () => ({}) })), /postQuestionForm\(\) requires the questionForms capability/);
  assert.throws(() => validatePlatformAdapter(probe({}, FORMS)), /questionForms requires postQuestionForm\(\)/);
  const paired = validatePlatformAdapter(probe({ postQuestionForm: async () => ({}), workspaceAccess: async () => ({}) }, FORMS));
  assert.equal(typeof paired.postQuestionForm, "function");
  assert.equal(typeof paired.workspaceAccess, "function");
  // A service that serves one value of a many-valued capability: only that value asks for it.
  assert.throws(() => validatePlatformAdapter(probe({}, { codeChannels: "native" })), /codeChannels "native" requires codeChannels\(\)/);
  assert.throws(() => validatePlatformAdapter(probe({ codeChannels: () => ({}) }, { codeChannels: "space" })), /codeChannels\(\) requires the codeChannels "native" capability/);
  assert.throws(() => validatePlatformAdapter(probe({ codeChannels: () => ({}) })), /codeChannels\(\) requires the codeChannels "native" capability/);
  assert.ok(validatePlatformAdapter(probe({}, { codeChannels: "space" })), "a code-space surface needs no native service");
  assert.equal(typeof validatePlatformAdapter(probe({ codeChannels: () => ({}) }, { codeChannels: "native" })).codeChannels, "function");
});

// adminRouter is the one unpaired service a chat system may leave out (only Teams has admin
// routes; see test/admin-adapter-routes.test.ts); codeChannels is Slack's alone (codeChannels
// "native"; Google Chat's "space" works through its live connector, Teams has none).
test("every built-in chat system offers every service, matching its capabilities", () => {
  for (const id of PLATFORM_IDS) {
    for (const name of Object.keys(ADAPTER_SERVICES).filter(name => name !== "adminRouter" && name !== "codeChannels")) {
      assert.equal(typeof platformFor(id)[name], "function", `${id}.${name}`);
      assert.equal(typeof platformService(id, name), "function", `${id}.${name}`);
    }
  }
  const native = Object.fromEntries(PLATFORM_IDS.map((id: string) => [id, typeof platformFor(id).codeChannels === "function"]));
  assert.deepEqual(native, { slack: true, msteams: false, googlechat: false });
  assert.throws(() => platformService("msteams", "codeChannels"), (error: Error & { status?: number }) =>
    error.status === 501 && error.message === "Microsoft Teams conversations cannot open native code channels.");
});

test("platformService binds the adapter's own function and refuses with 501 otherwise", async () => {
  const health = platformService("slack", "health");
  assert.deepEqual(await health(), { ready: true, detail: "" });
  assert.equal(typeof platformService("", "workspaceAccess"), "function", "a missing id is a stored Slack row");
  assert.throws(() => platformService("slack", "readMinds"), (error: Error) => error instanceof TypeError && /Unknown platform service "readMinds"/.test(error.message));
  // A chat system this build does not know is refused, never answered with Slack's service.
  assert.throws(() => platformService("carrier-pigeon", "workspaceAccess"), (error: Error & { status?: number }) =>
    error.status === 501 && error.message === "carrier-pigeon conversations cannot open their workspace from here.");
  assert.throws(() => platformService("carrier-pigeon", "postQuestionForm"), (error: Error & { status?: number }) =>
    error.status === 501 && error.message === "carrier-pigeon conversations cannot show question forms.");
});

// ── Truth tables ───────────────────────────────────────────────────────────────────────────────
// OLD: `Boolean(adapter.workspaceAccess) && richCards ∈ {adaptive-cards, cards-v2}` (share_file) and
// `Boolean(adapter.workspaceAccess)` (private settings), recorded on the three adapters before the
// change. NEW: the richCards capability alone.
const OLD = { slack: false, msteams: true, googlechat: true } as const;
const CHANNELS = { slack: "C_TRUTH", msteams: "teams:19:truth@thread.tacv2", googlechat: "gchat:spaces/truth" } as const;

test("share_file: native card controls on exactly the chat systems they were on before", () => {
  for (const [platform, controls] of Object.entries(OLD) as [keyof typeof OLD, boolean][]) {
    const schemas = new Map<string, { description: string; inputSchema: Record<string, unknown> }>();
    register({ registerTool: (name: string, schema: { description: string; inputSchema: Record<string, unknown> }) => schemas.set(name, schema) },
      { channelId: CHANNELS[platform], slug: `truth-${platform}`, createdBy: "U1", text: (t: string) => t, requireChannelAccess: async () => true });
    const share = schemas.get("share_file");
    assert.ok(share, platform);
    assert.equal(/as native private file controls/.test(share.description), controls, platform);
    assert.equal(Object.hasOwn(share.inputSchema, "comment"), !controls, `${platform}: the upload shape takes a comment`);
  }
});

test("private settings page: offered on exactly the chat systems it was offered on before", async (t) => {
  resetConversationSettingsStateForTests();
  t.after(resetConversationSettingsStateForTests);
  const reads: string[] = [];
  // Each chat system's roster read is a spy; the page must not even ask Slack's.
  registerTransport("slack", { getClient: () => ({ conversations: { members: async () => { reads.push("slack"); return { members: ["U_TRUTH"] }; } } }) });
  const live = (platform: string) => ({ getConnector: () => ({ capabilities: { buttons: true, modals: true, questionForms: true },
    api: { listMembers: async () => { reads.push(platform); return [{ id: "U_TRUTH" }]; } } }) });
  registerTransport("msteams", live("msteams"));
  registerTransport("googlechat", live("googlechat"));
  t.after(() => { for (const id of ["slack", "msteams", "googlechat"]) unregisterTransport(id); });
  await store.setUser("U_TRUTH", { approved: true });
  const app = express();
  app.use("/conversation-settings", createConversationSettingsRouter());
  const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  for (const [platform, offered] of Object.entries(OLD) as [keyof typeof OLD, boolean][]) {
    const channelId = CHANNELS[platform];
    const entry = await store.upsertChannelEntry(channelId, { name: `truth-${platform}`, platform, type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, store.defaultChannelMeta({ channelId, name: entry.name, platform, type: "channel", isDM: false }));
    reads.length = 0;
    const url = createConversationSettingsGrantUrl({ baseUrl: base, channelId, slug: entry.slug, ownerId: "U_TRUTH" });
    const response = await fetch(url, { redirect: "manual" });
    // The roster read is what tells "offered" from "refused before any check".
    assert.equal(reads.length > 0, offered, platform);
    assert.ok(reads.every((read) => read === platform), platform);
    if (!offered) assert.equal(response.status, 403, platform);
  }
});
