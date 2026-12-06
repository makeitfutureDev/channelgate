// What every door that changes a person's OWN settings stores, which audit event it writes and
// whether it drops the live relays of a removed personal Composio account: reminders (nudges),
// pending-decision summaries, reply mentions, voice auto-start, voice preferences and the personal
// Composio account. One row per door and setting, so a change of behaviour on one door is a
// changed row here, and every other row stays as it was.
//
// Recorded first against the doors as they were, then moved with them onto the settings layer
// (src/gateway/settings/personal.ts). The rows marked CHANGED are what converged: every door now
// writes the same events (`via` the kind of door, `source` the exact surface), the tools and the
// admin page are audited, and removing the Composio account takes the label with it and drops the
// live relays on every door. The token tools save only in the person's own direct message.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Loose = Record<string, any>;
const store = await import("../src/config/store.js") as unknown as {
  setUser(id: string, patch: Loose): Promise<Loose>; getUser(id: string): Promise<Loose | null>;
  upsertChannelEntry(id: string, entry: Loose): Promise<Loose>; saveChannelMeta(slug: string, meta: Loose): Promise<unknown>;
  defaultChannelMeta(entry: Loose): Loose; getChannelMeta(slug: string): Promise<Loose>; patchChannelMeta(slug: string, patch: unknown): Promise<Loose>;
};
const { saveSettings } = await import("../src/config/settings.js") as unknown as { saveSettings(patch: Loose): void };
const { getDb } = await import("../src/db/index.js") as unknown as { getDb(): { prepare(sql: string): { all(...args: unknown[]): Loose[]; get(...args: unknown[]): Loose } } };
const relays = await import("../src/mcp/remote-mcp-registry.js") as unknown as {
  registerRemoteMcps(input: Loose): void; hasRemoteMcps(jti: string): boolean; clearRemoteMcpsWhere(predicate: () => boolean): void;
};
const nudgesHome = await import("../src/slack/home-nudges.js") as unknown as Loose;
const mentionsHome = await import("../src/slack/home-reply-mentions.js") as unknown as Loose;
const voiceHome = await import("../src/slack/home-voice-auto-start.js") as unknown as Loose;
const composioHome = await import("../src/slack/home-composio.js") as unknown as Loose;
const slackApp = await import("../src/slack/app.js") as unknown as Loose;
// The agent's door to a person's own settings: change_setting's `personal.*` keys (the older
// set_my_* / clear_my_composio_token tools are its aliases since 0.7.3).
const { register: registerSettingsTools } = await import("../src/mcp/tools/settings.ts") as unknown as { register(server: unknown, ctx: Loose): void };
const { handleCatalogAction } = await import("../src/platforms/conversation-settings/catalog.ts") as unknown as { handleCatalogAction(action: string, data: Loose, ctx: Loose, ui: unknown): Promise<unknown> };
const { applyUserSettingsChange } = await import("../src/gateway/user-settings.js") as unknown as { applyUserSettingsChange(userId: string, input: Loose, options?: Loose): Promise<Loose> };
const { createUsersRouter } = await import("../src/web/routes/users.js") as unknown as { createUsersRouter(options?: Loose): unknown };
const express = (await import("express")).default as unknown as (() => Loose) & { json(): unknown };
const http = await import("node:http");
type Listener = Parameters<typeof http.createServer>[0];

const TOKEN = "ak_characterization_token_0001";

// ── Who, and what was written ─────────────────────────────────────────────────────────────────
let sequence = 0;
async function personFor(door: string): Promise<string> {
  const id = `U0PCH${door.toUpperCase().replace(/[^A-Z]/g, "")}${++sequence}`;
  await store.setUser(id, { name: id, approved: true, isAdmin: false, composioToken: "", composioTokenLabel: "", replyMentions: false });
  return id;
}
const lastEventId = (): number => Number(getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
function eventsAfter(id: number, user: string): Loose[] {
  return getDb().prepare("SELECT event, channel, author, slug, data FROM events WHERE id > ? ORDER BY id").all(id)
    .map((row) => ({ event: row.event, ...(row.channel ? { channel: row.channel } : {}), ...(row.author ? { author: row.author } : {}), ...(row.slug ? { slug: row.slug } : {}), ...(row.data ? JSON.parse(row.data) : {}) }))
    .filter((row) => JSON.stringify(row).includes(user));
}
const pick = (record: Loose | null, fields: readonly string[]): Loose => Object.fromEntries(fields.map((name) => [name, record?.[name]]));
function relayFor(user: string): string {
  const jti = `pch-relay-${user}`;
  relays.registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": { url: "https://example.com/mcp", headers: {} } }, meta: { authorId: user } });
  return jti;
}

/** One door changing one setting: what it stored, the events it wrote, and whether relays were dropped. */
async function observe(fields: readonly string[], act: (user: string) => Promise<unknown>, { door = "x", before = {} as Loose } = {}) {
  const user = await personFor(door);
  if (Object.keys(before).length) await store.setUser(user, before);
  const jti = relayFor(user);
  const since = lastEventId();
  await act(user);
  const revoked = !relays.hasRemoteMcps(jti);
  relays.clearRemoteMcpsWhere(() => true);
  return { user, stored: pick(await store.getUser(user), fields), events: eventsAfter(since, user), revoked };
}

// ── The doors ────────────────────────────────────────────────────────────────────────────────
function slackHome(register: (app: Loose, options: Loose) => void) {
  const actions = new Map<string, (args: Loose) => Promise<void>>(), views = new Map<string, (args: Loose) => Promise<void>>();
  register({ action: (id: string, fn: (args: Loose) => Promise<void>) => actions.set(id, fn), view: (id: string, fn: (args: Loose) => Promise<void>) => views.set(id, fn) }, { publishHome: async () => {} });
  return { actions, views };
}
const ack = async () => {};
const homeToggle = (register: (app: Loose, options: Loose) => void, actionId: string, value: "on" | "off") => async (user: string) => {
  const { actions } = slackHome(register);
  await actions.get(actionId)!({ ack, body: { user: { id: user } }, action: { value }, client: {} });
};
const composioModal = (token: string, label: string) => ({ state: { values: {
  [composioHome.COMPOSIO_TOKEN_BLOCK]: { [composioHome.COMPOSIO_TOKEN_INPUT]: { value: token } },
  [composioHome.COMPOSIO_LABEL_BLOCK]: { [composioHome.COMPOSIO_LABEL_INPUT]: { value: label } },
} } });

async function slackSettingsContext(user: string): Promise<Loose> {
  const channelId = `C0PCH${++sequence}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `pch-${sequence}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }));
  return { entry, meta: await store.getChannelMeta(entry.slug), clicker: user, userIsAdmin: false, userIsApproved: true };
}

function toolServer(user: string, extra: Loose = {}) {
  // The person's own direct message, unless a test says otherwise.
  const dm = { isDM: true, type: "im", dmUserId: user, channelId: `D0PCH${user}` };
  const tools = new Map<string, (args: Loose) => Promise<Loose>>();
  const server = { registerTool: (name: string, _definition: unknown, handler: (args: Loose) => Promise<Loose>) => tools.set(name, handler) };
  registerSettingsTools(server, { createdBy: user, principalTrusted: true, text: (message: string) => ({ content: [{ type: "text", text: message }] }),
    channelId: "", slug: "", threadKey: "", origin: "slack_foreground", toolset: "full", requireAdmin: async () => false, requireManage: async () => false,
    requireChannelAccess: async () => true, loadMeta: async () => dm, ...extra });
  return tools;
}

const teamsUi = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text }),
  input: (id: string, label: string, value: string) => ({ type: "Input.Text", id, label, value }),
  choice: (id: string, label: string, value: string, choices: unknown) => ({ type: "Input.ChoiceSet", id, label, value, choices }),
  execute: (title: string, action: string, data = {}) => ({ title, action, data }),
  buttons: (actions: unknown) => ({ type: "ActionSet", actions }),
};
async function teamsContext(user: string): Promise<Loose> {
  const channelId = `msteams:pch-${++sequence}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `pch-teams-${sequence}`, platform: "msteams", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, store.defaultChannelMeta({ channelId, name: entry.name, platform: "msteams", type: "channel", isDM: false }));
  const ctx: Loose = { entry, meta: await store.getChannelMeta(entry.slug), ownerId: user, channelId, userIsAdmin: false, userIsApproved: true, state: {}, source: "teams_settings" };
  ctx.authorize = async () => { ctx.meta = await store.getChannelMeta(entry.slug); return ctx; };
  ctx.patch = async (updater: (current: Loose, fresh: Loose) => Loose) => { const fresh = await ctx.authorize(); ctx.meta = await store.patchChannelMeta(entry.slug, (current: Loose) => updater(current, fresh)); return ctx.meta; };
  return ctx;
}

async function adminPut(user: string, body: Loose): Promise<number> {
  const app = express();
  app.use(express.json());
  app.use("/api", createUsersRouter());
  const server = http.createServer(app as unknown as Listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/users/${encodeURIComponent(user)}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return response.status;
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

const activity = (input: Loose) => (user: string) => applyUserSettingsChange(user, input);
const COMPOSIO_FIELDS = ["composioToken", "composioTokenLabel"] as const;
const WITH_TOKEN = { composioToken: TOKEN, composioTokenLabel: "Work" };

test.beforeEach(() => { saveSettings({ composioMode: "personal" }); relays.clearRemoteMcpsWhere(() => true); });

// ── Reminders, summaries, reply mentions, voice auto-start ────────────────────────────────────
test("Slack App Home: the three toggles store the field and write their own event with via app_home", async () => {
  for (const [register, actionId, field, event] of [
    [nudgesHome.registerNudgeHomeActions, nudgesHome.NUDGE_HOME_TOGGLE_ACTION, "nudges", "user_nudges_changed"],
    [mentionsHome.registerReplyMentionsHomeActions, mentionsHome.REPLY_MENTIONS_HOME_TOGGLE_ACTION, "replyMentions", "user_reply_mentions_changed"],
    [voiceHome.registerVoiceAutoStartHomeActions, voiceHome.VOICE_AUTO_START_HOME_TOGGLE_ACTION, "voiceAutoStart", "user_voice_auto_start_changed"],
  ] as const) {
    const seen = await observe([field], homeToggle(register, actionId, "on"), { door: "home" });
    assert.deepEqual(seen.stored, { [field]: true }, field);
    // CHANGED: via names the kind of door, source the surface (was via "app_home").
    assert.deepEqual(seen.events, [{ event, author: seen.user, enabled: true, via: "menu", source: "app_home" }], field);
    assert.equal(seen.revoked, false, field);
  }
});

test("the gateway tool for reply mentions and voice auto-start stores the field and writes their event", async () => {
  for (const [key, field, event] of [["personal.replyMentions", "replyMentions", "user_reply_mentions_changed"], ["personal.voiceAutoStart", "voiceAutoStart", "user_voice_auto_start_changed"]] as const) {
    const seen = await observe([field], async (user) => toolServer(user).get("change_setting")!({ key, value: "on" }), { door: "tool" });
    assert.deepEqual(seen.stored, { [field]: true }, key);
    // CHANGED: audited (was no event).
    assert.deepEqual(seen.events, [{ event, author: seen.user, enabled: true, via: "tool", source: "mcp" }], key);
  }
});

test("the admin page stores reminders and reply mentions and writes their events, naming the console", async () => {
  const seen = await observe(["nudges", "replyMentions"], async (user) => assert.equal(await adminPut(user, { nudges: true, replyMentions: true }), 200), { door: "admin" });
  assert.deepEqual(seen.stored, { nudges: true, replyMentions: true });
  // CHANGED: audited (was no event); `actor` names who changed another person's setting.
  const admin = { actor: "admin-ui", via: "admin", source: "admin-ui" };
  assert.deepEqual(seen.events, [{ event: "user_nudges_changed", author: seen.user, enabled: true, ...admin }, { event: "user_reply_mentions_changed", author: seen.user, enabled: true, ...admin }]);
  assert.equal(seen.revoked, false);
});

test("the Activity page: each toggle and the voice preferences write their own event with via activity_settings", async () => {
  for (const [action, field, event] of [
    ["nudges", "nudges", "user_nudges_changed"], ["followupDigests", "followupDigests", "user_followup_digests_changed"],
    ["replyMentions", "replyMentions", "user_reply_mentions_changed"], ["voiceAutoStart", "voiceAutoStart", "user_voice_auto_start_changed"],
  ] as const) {
    const seen = await observe([field], activity({ action, enabled: false }), { door: "activity", before: { [field]: true } });
    assert.deepEqual(seen.stored, { [field]: false }, action);
    // CHANGED: via "activity", source "activity_settings" (was via "activity_settings").
    assert.deepEqual(seen.events, [{ event, author: seen.user, enabled: false, via: "activity", source: "activity_settings" }], action);
  }
  // CHANGED: a provider is accepted only once the gateway has it set up (settings-screens-activity-personal).
  saveSettings({ voiceCallsEnabled: true, geminiApiKey: "AIzaTestKey_0123456789abc" });
  const voice = await observe(["voicePreferences"], activity({ action: "voice.save", language: "Romanian", style: "conversational", patience: "patient", instructions: "Be brief.", provider: "gemini", taskSpeed: "quick", voiceCommands: false, muteWords: "hush", unmuteWords: "" }), { door: "activity" });
  assert.deepEqual(voice.stored, { voicePreferences: { language: "Romanian", style: "conversational", patience: "patient", instructions: "Be brief.", provider: "gemini", taskSpeed: "quick", voiceCommands: false, muteWords: "hush", unmuteWords: "" } });
  assert.deepEqual(voice.events, [{ event: "user_voice_preferences_changed", author: voice.user, language: true, style: "conversational", patience: "patient", instructions: 9, provider: "gemini", taskSpeed: "quick", voiceCommands: false, muteWords: true, unmuteWords: false, via: "activity", source: "activity_settings" }]);
  saveSettings({ voiceCallsEnabled: false, geminiApiKey: "" });
});

// ── The personal Composio account ─────────────────────────────────────────────────────────────
test("Slack App Home: a save stores token and label; a clear drops both and the relays", async () => {
  const saved = await observe(COMPOSIO_FIELDS, async (user) => {
    const { views } = slackHome(composioHome.registerComposioHomeActions);
    await views.get(composioHome.COMPOSIO_HOME_MODAL)!({ ack, body: { user: { id: user } }, view: composioModal(TOKEN, "Work"), client: {} });
  }, { door: "home" });
  assert.deepEqual(saved.stored, WITH_TOKEN);
  // CHANGED: the one connection event (was composio_token_set).
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", via: "menu", source: "app_home" }]);
  const cleared = await observe(COMPOSIO_FIELDS, async (user) => {
    const { actions } = slackHome(composioHome.registerComposioHomeActions);
    await actions.get(composioHome.COMPOSIO_HOME_CLEAR_ACTION)!({ ack, body: { user: { id: user } }, client: {} });
  }, { door: "home", before: WITH_TOKEN });
  assert.deepEqual(cleared.stored, { composioToken: "", composioTokenLabel: "" });
  // CHANGED: the one removal event (was composio_token_cleared), and the live relays are dropped (were not).
  assert.deepEqual(cleared.events, [{ event: "user_connection_removed", user: cleared.user, connection: "composio", via: "menu", source: "app_home" }]);
  assert.equal(cleared.revoked, true);
});

test("Slack Settings → You: a save stores token and label; a remove drops both and the relays", async () => {
  const saved = await observe(COMPOSIO_FIELDS, async (user) => {
    assert.deepEqual(await slackApp.saveSettingsForm("composio:p", { token: TOKEN, label: "Work" }, await slackSettingsContext(user)), { notice: "✅ Saved your Composio account." });
  }, { door: "slack" });
  assert.deepEqual(saved.stored, WITH_TOKEN);
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", via: "menu", source: "slack-settings" }]);
  const removed = await observe(COMPOSIO_FIELDS, async (user) => {
    assert.equal(await slackApp.removeSettingsForm("composio:p", await slackSettingsContext(user)), "🗑️ Removed your Composio account.");
  }, { door: "slack", before: WITH_TOKEN });
  // CHANGED: the label goes with the token (was kept).
  assert.deepEqual(removed.stored, { composioToken: "", composioTokenLabel: "" });
  assert.deepEqual(removed.events, [{ event: "user_connection_removed", user: removed.user, connection: "composio", via: "menu", source: "slack-settings" }]);
  assert.equal(removed.revoked, true);
});

test("the gateway tool: a save in the person's own direct message stores the token; elsewhere it is refused; a clear drops the label and the relays", async () => {
  const saved = await observe(COMPOSIO_FIELDS, async (user) => toolServer(user).get("change_setting")!({ key: "personal.composioToken", value: TOKEN }), { door: "tool" });
  assert.deepEqual(saved.stored, { composioToken: TOKEN, composioTokenLabel: "" });
  // CHANGED: audited (was no event).
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", via: "tool", source: "mcp" }]);
  // CHANGED: outside the person's own direct message a key is not stored (was stored).
  let answer: Loose = {};
  const shared = await observe(COMPOSIO_FIELDS, async (user) => { answer = await toolServer(user, { loadMeta: async () => ({ isDM: false, type: "channel" }) }).get("change_setting")!({ key: "personal.composioToken", value: TOKEN }); }, { door: "tool" });
  assert.deepEqual(shared.stored, { composioToken: "", composioTokenLabel: "" });
  assert.match(answer.content[0].text, /only where nobody else sees it[\s\S]*DELETE the message that contained the token/);
  assert.doesNotMatch(JSON.stringify(answer), new RegExp(TOKEN));
  const cleared = await observe(COMPOSIO_FIELDS, async (user) => toolServer(user).get("change_setting")!({ key: "personal.composioToken", value: "" }), { door: "tool", before: WITH_TOKEN });
  // CHANGED: the label goes with the token (was kept), and the removal is audited (was not).
  assert.deepEqual(cleared.stored, { composioToken: "", composioTokenLabel: "" });
  assert.deepEqual(cleared.events, [{ event: "user_connection_removed", user: cleared.user, connection: "composio", via: "tool", source: "mcp" }]);
  assert.equal(cleared.revoked, true);
});

test("Microsoft Teams and Google Chat My connections: a save and a remove write the connection events; the remove drops the label and the relays", async () => {
  const saved = await observe(COMPOSIO_FIELDS, async (user) => handleCatalogAction("settings.personal.save", { personalComposioToken: TOKEN }, await teamsContext(user), teamsUi), { door: "teams" });
  assert.deepEqual(saved.stored, { composioToken: TOKEN, composioTokenLabel: "" });
  // CHANGED: the one connection event (was user_connections_updated with the field names).
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", via: "menu", source: "teams_settings" }]);
  const removed = await observe(COMPOSIO_FIELDS, async (user) => handleCatalogAction("settings.personal.remove", { connection: "composio" }, await teamsContext(user), teamsUi), { door: "teams", before: WITH_TOKEN });
  // CHANGED: the label goes with the token (was kept), and the removal event.
  assert.deepEqual(removed.stored, { composioToken: "", composioTokenLabel: "" });
  assert.deepEqual(removed.events, [{ event: "user_connection_removed", user: removed.user, connection: "composio", via: "menu", source: "teams_settings" }]);
  assert.equal(removed.revoked, true);
});

test("the admin page: a token and a label are stored; a clear drops both and the relays; both are audited naming the console", async () => {
  const admin = { actor: "admin-ui", via: "admin", source: "admin-ui" };
  const saved = await observe(COMPOSIO_FIELDS, async (user) => assert.equal(await adminPut(user, { composioToken: TOKEN, composioTokenLabel: "Work" }), 200), { door: "admin" });
  assert.deepEqual(saved.stored, WITH_TOKEN);
  // CHANGED: audited (was no event).
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", ...admin }]);
  const cleared = await observe(COMPOSIO_FIELDS, async (user) => assert.equal(await adminPut(user, { clearComposioToken: true }), 200), { door: "admin", before: WITH_TOKEN });
  // CHANGED: the label goes with the token (was kept), and the removal is audited.
  assert.deepEqual(cleared.stored, { composioToken: "", composioTokenLabel: "" });
  assert.deepEqual(cleared.events, [{ event: "user_connection_removed", user: cleared.user, connection: "composio", ...admin }]);
  assert.equal(cleared.revoked, true);
});

test("the Activity page: a save stores token and label; a remove drops both and the relays; both name activity_settings; SDK mode refuses a save", async () => {
  const saved = await observe(COMPOSIO_FIELDS, activity({ action: "composio.save", token: TOKEN, label: "Work" }), { door: "activity" });
  assert.deepEqual(saved.stored, WITH_TOKEN);
  assert.deepEqual(saved.events, [{ event: "user_connection_updated", user: saved.user, connection: "composio", via: "activity", source: "activity_settings" }]);
  const removed = await observe(COMPOSIO_FIELDS, activity({ action: "composio.remove" }), { door: "activity", before: WITH_TOKEN });
  assert.deepEqual(removed.stored, { composioToken: "", composioTokenLabel: "" });
  assert.deepEqual(removed.events, [{ event: "user_connection_removed", user: removed.user, connection: "composio", via: "activity", source: "activity_settings" }]);
  assert.equal(removed.revoked, true);
  saveSettings({ composioMode: "sdk" });
  const user = await personFor("sdk");
  await assert.rejects(applyUserSettingsChange(user, { action: "composio.save", token: TOKEN }), /SDK mode/);
  assert.equal((await store.getUser(user))?.composioToken, "");
});
