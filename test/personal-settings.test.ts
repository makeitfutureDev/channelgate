// A person's own settings on the settings layer (src/gateway/settings/personal.ts): only the
// person changes them, a key never leaves the layer, a shared surface takes no key, `/my` answers
// only privately, and the voice changes none of them. What each door stores and audits is
// test/personal-settings-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Loose = Record<string, any>;
const store = await import("../src/config/store.js") as unknown as { setUser(id: string, patch: Loose): Promise<Loose>; getUser(id: string): Promise<Loose | null> };
const { saveSettings } = await import("../src/config/settings.js") as unknown as { saveSettings(patch: Loose): void };
const { getDb } = await import("../src/db/index.js") as unknown as { getDb(): { prepare(sql: string): { all(...args: unknown[]): Loose[] } } };
const { describeSettings, changeSettings } = await import("../src/gateway/settings/service.ts");
const { PERSONAL_SETTINGS, PERSONAL_TOGGLES, NOT_BY_VOICE, NOT_HANDED_ON, VOICE_PROVIDER_NOT_SET_UP } = await import("../src/gateway/settings/personal.ts");
const { personalDoor } = await import("../src/gateway/personal-settings.ts");
const { myCommandText, MY_SETTING_NAMES } = await import("../src/gateway/my-command.ts");
const { dispatchPersonalCommand } = await import("../src/gateway/chat-home.ts");
const { MY_COMMAND, PERSONAL_COMMAND, SHARED_PERSONAL_COMMAND } = await import("../src/gateway/personal-commands.ts");
const { createVoiceSettings, voiceSettingKeys, voiceSettingsRule } = await import("../src/gateway/voice/settings-tools.ts");
const { personalSettingsCardRows } = await import("../src/platforms/personal-settings-card.ts");
const { register: registerSettingsTools } = await import("../src/mcp/tools/settings.ts");
const { retiredCall, retiredToolAnswer } = await import("../src/mcp/tool-names.ts");
const { handleCatalogAction } = await import("../src/platforms/conversation-settings/catalog.ts") as unknown as { handleCatalogAction(action: string, data: Loose, ctx: Loose, ui: unknown): Promise<unknown> };
import type { DoorContext, SettingActor } from "../src/gateway/settings/types.ts";

const MINE = "U0PSMINE", OTHER = "U0PSOTHER", PENDING = "U0PSPENDING";
const TOKEN = "ak_personal_settings_secret_0042";
const door = (kind: DoorContext["door"], actor: Partial<SettingActor> & { accountId: string }, surface: "private" | "shared" = "private"): DoorContext =>
  personalDoor({ door: kind, source: `test-${kind}`, accountId: actor.accountId, surface, ...(actor.principal ? { principal: actor.principal } : {}),
    ...(actor.trusted === false ? { trusted: false } : {}), ...(actor.origin ? { origin: actor.origin } : {}) });
const change = (d: DoorContext, changes: Record<string, unknown>, userId = "") =>
  changeSettings({ target: userId ? { userId } : {}, scope: "person", changes: Object.entries(changes).map(([key, value]) => ({ key, value })) }, d);
const eventRows = () => getDb().prepare("SELECT event, author, data FROM events ORDER BY id").all();

test.beforeEach(async () => {
  saveSettings({ composioMode: "personal" });
  await store.setUser(MINE, { name: "Mine", approved: true, replyMentions: false, nudges: false, composioToken: "", composioTokenLabel: "" });
  await store.setUser(OTHER, { name: "Other", approved: true, replyMentions: false, composioToken: "other-token-kept", composioTokenLabel: "theirs" });
  await store.setUser(PENDING, { name: "Pending", approved: false, replyMentions: false });
});

test("every personal setting is the person's own: scope person, authority self, never by voice", () => {
  assert.ok(PERSONAL_SETTINGS.length >= 15);
  for (const definition of PERSONAL_SETTINGS) {
    assert.deepEqual([...definition.scopes], ["person"], definition.key);
    assert.equal(definition.group, "personal", definition.key);
    assert.deepEqual(definition.doors.voice, { excluded: NOT_HANDED_ON, anyIntermediary: true }, definition.key);
  }
  assert.deepEqual(voiceSettingKeys().filter((key) => key.startsWith("personal.")), []);
  assert.match(voiceSettingsRule(), /none of the caller's own settings[\s\S]*\/my/);
  // The voice is told to SAY that voice cannot change them, not only where they are changed.
  assert.match(voiceSettingsRule(), /say first that these are not changed by voice, then that they change them on their Activity page or with \/my/);
  assert.match(voiceSettingsRule(), /changed:false, say that sentence in full/);
});

test("only the person changes their own settings: another account, the run API, an agent and an unvouched run are refused", async () => {
  // A change naming another account is refused; with no account named it is the actor's own.
  assert.equal((await change(door("menu", { accountId: MINE }), { "personal.replyMentions": true }, OTHER)).ok, false);
  assert.equal((await store.getUser(OTHER))?.replyMentions, false);
  assert.equal((await change(door("menu", { accountId: MINE }), { "personal.replyMentions": true })).ok, true);
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  // A read for another returns the reader's own.
  const read = await describeSettings({ userId: OTHER }, door("menu", { accountId: MINE }), { scope: "person", keys: ["personal.replyMentions"] });
  assert.equal(read[0].value, true);
  for (const [name, actor] of [
    ["run API", { accountId: "api", principal: "api" as const, origin: "api_foreground" as const }],
    ["agent", { accountId: "agent:elsewhere", principal: "agent" as const, origin: "slack_foreground" as const }],
    ["unvouched", { accountId: OTHER, trusted: false, origin: "slack_foreground" as const }],
  ] as const) {
    const result = await change(door("tool", actor), { "personal.replyMentions": true });
    assert.equal(result.ok, false, name);
  }
  assert.equal((await store.getUser(OTHER))?.replyMentions, false);
  // A run nobody started changes nothing (owner decision 16).
  const scheduled = await change(door("tool", { accountId: MINE, origin: "schedule" as never }), { "personal.replyMentions": false });
  assert.equal(scheduled.ok, false);
  // The admin dashboard changes another person's reminders, and the audit names the console.
  const admin: DoorContext = { door: "admin", source: "admin-ui", surface: "private", actor: { accountId: "", principal: "admin-console", trusted: true }, admission: async () => {} };
  assert.equal((await change(admin, { "personal.nudges": true }, OTHER)).ok, true);
  assert.equal((await store.getUser(OTHER))?.nudges, true);
  // …but not what only the person's own page changes.
  const refused = await change(admin, { "personal.voiceAutoStart": true }, OTHER);
  assert.equal(refused.ok, false);
});

test("a key never leaves the layer: views, outcomes, read-back and audit rows say only set or not set", async () => {
  const result = await change(door("menu", { accountId: MINE }), { "personal.composioToken": TOKEN, "personal.composioLabel": "Work" });
  assert.equal(result.ok, true);
  assert.equal((await store.getUser(MINE))?.composioToken, TOKEN);
  for (const kind of ["tool", "command", "menu", "activity"] as const) {
    const views = await describeSettings({}, door(kind, { accountId: MINE, origin: "slack_foreground" as never }, "private"), { scope: "person" });
    assert.doesNotMatch(JSON.stringify(views), new RegExp(TOKEN), kind);
  }
  // The tool and the typed command show no last four characters either.
  const tool = (await describeSettings({}, door("tool", { accountId: MINE, origin: "slack_foreground" as never }, "private"), { scope: "person", keys: ["personal.composioToken"] }))[0];
  assert.deepEqual(tool.value, { configured: true });
  assert.equal(tool.last4, undefined);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
  assert.doesNotMatch(JSON.stringify(eventRows()), new RegExp(TOKEN));
});

test("`default` is never stored as a Composio key", async () => {
  await store.setUser(MINE, { composioToken: "" });
  for (const value of ["default", " Default "]) {
    const refused = await change(door("menu", { accountId: MINE }), { "personal.composioToken": value });
    assert.equal(refused.ok, false, value);
    assert.match(JSON.stringify(refused), /isn't a Composio key/);
  }
  assert.equal((await store.getUser(MINE))?.composioToken, "");
});

test("a shared surface lists no key and refuses one, but a removal works there", async () => {
  const shared = door("menu", { accountId: MINE }, "shared");
  assert.equal((await describeSettings({}, shared, { scope: "person" })).some((view) => view.key === "personal.composioToken"), false);
  const refused = await change(shared, { "personal.composioToken": TOKEN });
  assert.equal(refused.ok, false);
  assert.equal((await store.getUser(MINE))?.composioToken, "");
  await store.setUser(MINE, { composioToken: TOKEN, composioTokenLabel: "Work" });
  assert.equal((await change(shared, { "personal.composioToken": "" })).ok, true);
  assert.deepEqual([(await store.getUser(MINE))?.composioToken, (await store.getUser(MINE))?.composioTokenLabel], ["", ""]);
});

test("Composio's SDK mode refuses a personal key on every door", async () => {
  saveSettings({ composioMode: "sdk" });
  for (const kind of ["menu", "activity", "tool"] as const) {
    const result = await change(door(kind, { accountId: MINE, origin: "slack_foreground" as never }), { "personal.composioToken": TOKEN });
    assert.equal(result.ok, false, kind);
    if (!result.ok) assert.match(result.refusal.text, /SDK mode/, kind);
  }
  assert.equal((await store.getUser(MINE))?.composioToken, "");
});

test("the voice changes no personal setting, by its own tool or through a task it hands on", async () => {
  const voice = createVoiceSettings({ admit: async (_call: unknown, bound: unknown) => bound } as never);
  const call = { bound: { actor: { userId: MINE }, channelId: "C0PSVOICE", slug: "ps-voice", threadTs: "1.000" }, transcript: [] };
  assert.deepEqual(await voice.change(call as never, "id-1", { scope: "thread", setting: "personal.replyMentions", value: "on" }), { changed: false, say: NOT_BY_VOICE });
  // A spoken task reaches the tool door with the call's origin: the stricter voice rule applies.
  // So does a request handed on from the person's direct message, in words that do not claim a call.
  for (const origin of ["voice_call", "dm_request"]) {
    const delegated = await change(door("tool", { accountId: MINE, origin: origin as never }), { "personal.replyMentions": true });
    assert.equal(delegated.ok, false, origin);
    if (!delegated.ok) assert.equal(delegated.refusal.text, NOT_HANDED_ON, origin);
  }
  assert.equal((await store.getUser(MINE))?.replyMentions, false);
});

test("/my lists, shows and changes the person's own settings, refuses a key and an unapproved account", async () => {
  assert.ok(MY_COMMAND.test("/my") && MY_COMMAND.test("/my reminders off") && PERSONAL_COMMAND.test("/my x") && SHARED_PERSONAL_COMMAND.test("/MY"));
  assert.equal(MY_COMMAND.test("/mystery"), false);
  for (const key of Object.values(MY_SETTING_NAMES)) assert.ok(PERSONAL_SETTINGS.some((definition) => definition.key === key), key);
  const listed = await myCommandText({ actor: MINE, text: "/my" });
  assert.match(listed, /`reminders` — Quiet-thread reminders: off/);
  assert.match(listed, /`mentions` — Mention me in replies: off \(on\/off\)/);
  assert.match(await myCommandText({ actor: MINE, text: "/my mentions on" }), /Changed for you — Mention me in replies/);
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  assert.match(await myCommandText({ actor: MINE, text: "/my voice-style nope" }), /Choose a style/);
  const typedKey = await myCommandText({ actor: MINE, text: `/my composio ${TOKEN}` });
  assert.match(typedKey, /never typed in a message[\s\S]*delete the message that contained the key/);
  assert.equal(typedKey.includes(TOKEN), false);
  assert.equal((await store.getUser(MINE))?.composioToken, "");
  assert.match(await myCommandText({ actor: MINE, text: "/my wat on" }), /don't know a setting called `wat`/);
  assert.match(await myCommandText({ actor: PENDING, text: "/my mentions on" }), /approved users/);
  assert.equal((await store.getUser(PENDING))?.replyMentions, false);
});

test("/my is answered only privately: with no private path nothing is changed and the conversation hears only where to ask", async () => {
  const shared: string[] = [];
  const handled = await dispatchPersonalCommand({ platform: "msteams", actor: MINE, text: "/my mentions on", privately: { where: "none", send: async () => null } as never },
    async (text) => { shared.push(text); });
  assert.equal(handled, true);
  assert.deepEqual(shared, ["I answer `/my` only privately. Send `/my` in your personal chat with me."]);
  assert.equal((await store.getUser(MINE))?.replyMentions, false);
  const sent: string[] = [];
  await dispatchPersonalCommand({ platform: "msteams", actor: MINE, text: "/my mentions on",
    privately: { where: "direct-message", send: async (text: string) => { sent.push(text); return { where: "direct-message", conversationId: "dm", messageId: "1", text }; } } as never },
    async (text) => { shared.push(text); });
  assert.match(sent[0], /Changed for you/);
  assert.equal(shared.at(-1), "📬 I sent your `/my` answer to our personal chat.");
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  // A private path that then fails: the conversation hears that a change was made, never which.
  const lost = { where: "direct-message", send: async () => null } as never;
  await dispatchPersonalCommand({ platform: "msteams", actor: MINE, text: "/my mentions off", privately: lost }, async (text) => { shared.push(text); });
  assert.equal((await store.getUser(MINE))?.replyMentions, false);
  assert.match(shared.at(-1)!, /^I made the change you asked for with `\/my`, but I couldn’t reach you privately/);
  assert.doesNotMatch(shared.at(-1)!, /Mention/);
  // Nothing changed (a read, or the same value): the plain words.
  await dispatchPersonalCommand({ platform: "msteams", actor: MINE, text: "/my mentions off", privately: lost }, async (text) => { shared.push(text); });
  assert.match(shared.at(-1)!, /^I couldn’t reach you privately, so I did not answer `\/my` here/);
});

test("the agent's settings tools list and change the requester's own settings, a key only in their own direct message", async () => {
  const tools = new Map<string, (args: Loose) => Promise<Loose>>();
  const ctx = (meta: Loose | null, extra: Loose = {}) => ({ channelId: "C0PSTOOL", slug: "ps-tool", createdBy: MINE, threadKey: "1.000", origin: "slack_foreground", toolset: "full",
    principalTrusted: true, requireChannelAccess: async () => true, loadMeta: async () => meta, text: (message: string) => ({ content: [{ type: "text" as const, text: message }] }), ...extra });
  const fake = (into: Map<string, (args: Loose) => Promise<Loose>>) => ({ registerTool: (name: string, _d: unknown, handler: (args: Loose) => Promise<Loose>) => into.set(name, handler) });
  const said = (result: Loose): string => result.content.map((entry: Loose) => entry.text).join("\n");
  registerSettingsTools(fake(tools) as never, ctx({ isDM: false, type: "channel" }) as never);
  // Each own setting the older tools changed, with their words.
  const changed = await tools.get("change_setting")!({ key: "personal.replyMentions", value: "on" });
  assert.match(said(changed), /^Automatic reply mentions are now on for you\./);
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  assert.match(said(await tools.get("change_setting")!({ key: "personal.voiceAutoStart", value: "on" })), /^Voice auto-start is now on for you\. Reply with a voice clip/);
  assert.equal((await store.getUser(MINE))?.voiceAutoStart, true);
  assert.match(said(await tools.get("change_setting")!({ key: "personal.voiceAutoStart", value: "off" })), /^Voice auto-start is now off for you\. Mention me/);
  assert.equal((await store.getUser(MINE))?.voiceAutoStart, false);
  // A key pasted in a shared conversation: refused, nothing saved, and the person is told to delete the message.
  const shared = said(await tools.get("change_setting")!({ key: "personal.composioToken", value: TOKEN }));
  assert.match(shared, /only where nobody else sees it[\s\S]*Nothing was changed\.\n⚠️ Now DELETE the message that contained the token/);
  assert.ok(!shared.includes(TOKEN), "the key is never said back");
  assert.equal((await store.getUser(MINE))?.composioToken, "");
  const listed = said(await tools.get("list_settings")!({}));
  assert.match(listed, /Your own settings[\s\S]*personal\.nudges/);
  assert.doesNotMatch(listed, /personal\.composioToken/, "a channel lists no key");
  assert.doesNotMatch(listed, /personal\.composioLabel/, "the label is not the agent's to set");
  // In the person's own direct message the key is saved, said as configured only, then removed with ''.
  const inDm = new Map<string, (args: Loose) => Promise<Loose>>();
  registerSettingsTools(fake(inDm) as never, ctx({ isDM: true, type: "im", dmUserId: MINE }) as never);
  const saved = said(await inDm.get("change_setting")!({ key: "personal.composioToken", value: ` ${TOKEN} ` }));
  assert.match(saved, /^✅ Saved your Composio token\. It'll be used for your messages\.\n⚠️ Now DELETE the message that contained the token/);
  assert.ok(!saved.includes(TOKEN) && !saved.includes(TOKEN.slice(-4)), "not even a masked tail");
  assert.equal((await store.getUser(MINE))?.composioToken, TOKEN);
  const listedInDm = said(await inDm.get("list_settings")!({}));
  assert.match(listedInDm, /personal\.composioToken/, "the owner's direct message lists the key");
  assert.ok(!listedInDm.includes(TOKEN) && !listedInDm.includes(TOKEN.slice(-4)), "listed as configured only");
  // A paste the layer refuses still carries the warning (a key of the wrong shape).
  const malformed = said(await inDm.get("change_setting")!({ key: "personal.composioToken", value: "ak bad key" }));
  assert.match(malformed, /can't contain spaces[\s\S]*⚠️ Now DELETE the message/);
  assert.ok(!malformed.includes("ak bad key"));
  assert.equal((await store.getUser(MINE))?.composioToken, TOKEN);
  // Removal: anywhere, with no warning (nothing was pasted); the label goes with the key.
  await store.setUser(MINE, { composioTokenLabel: "work" });
  const removed = said(await tools.get("change_setting")!({ key: "personal.composioToken", value: "" }));
  assert.equal(removed, "🗑️ Removed your Composio token.");
  assert.equal((await store.getUser(MINE))?.composioToken, "");
  assert.equal((await store.getUser(MINE))?.composioTokenLabel, "");
  // Somebody the gateway did not vouch for: the run API, another channel's agent, an unvouched run.
  for (const who of [{ createdBy: "api", principalTrusted: false, apiPrincipal: true }, { createdBy: "agent:elsewhere", principalTrusted: false, agentPrincipal: true },
    { createdBy: MINE, principalTrusted: false }]) {
    const theirs = new Map<string, (args: Loose) => Promise<Loose>>();
    registerSettingsTools(fake(theirs) as never, ctx({ isDM: true, type: "im", dmUserId: MINE }, who) as never);
    for (const [key, value] of [["personal.composioToken", TOKEN], ["personal.replyMentions", "off"], ["personal.composioToken", ""]]) {
      const answer = await theirs.get("change_setting")!({ key, value });
      assert.equal(answer.isError, true, `${who.createdBy} ${key}`);
      assert.match(said(answer), /^🚫 No verified user context — your own settings and personal keys can only be changed from your own chat message\. Nothing was changed\.$/, `${who.createdBy} ${key}`);
    }
  }
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  assert.equal(await store.getUser("api"), null, "no personal record for the API principal");
});

test("the older personal tools are retired names that stand for change_setting's personal keys", () => {
  const call = (name: string, args: Loose) => retiredCall(name, args)!;
  assert.deepEqual(call("set_my_reply_mentions", { enabled: true }), { tool: "change_setting", args: { key: "personal.replyMentions", value: "on" } });
  assert.deepEqual(call("set_my_reply_mentions", { enabled: false }).args, { key: "personal.replyMentions", value: "off" });
  assert.deepEqual(call("set_my_voice_auto_start", { enabled: true }).args, { key: "personal.voiceAutoStart", value: "on" });
  // The key is a free-text argument: the new call carries it as given (change_setting checks it), and no answer repeats it.
  assert.deepEqual(call("set_my_composio_token", { token: TOKEN }).args, { key: "personal.composioToken", value: TOKEN });
  assert.ok(!retiredToolAnswer("set_my_composio_token", { args: { token: TOKEN } }).includes(TOKEN));
  assert.equal(call("clear_my_composio_token", { token: TOKEN }).args.value, "", "a removal never takes a key");
  // A switch that is not true or false gives no value, so the new call could not change anything.
  assert.deepEqual(call("set_my_reply_mentions", { enabled: "true" }).args, { key: "personal.replyMentions" });
  assert.deepEqual(call("set_my_voice_auto_start", {}).args, { key: "personal.voiceAutoStart" });
  // The fixed key comes last: an old call cannot aim at another setting.
  assert.equal(call("set_my_reply_mentions", { enabled: true, key: "posture.mode", value: "admin" }).args.key, "personal.replyMentions");
  assert.equal(call("set_my_reply_mentions", { enabled: true, key: "posture.mode", value: "admin" }).args.value, "on");
});

test("Microsoft Teams and Google Chat cards show the four preferences from the layer and change the clicker's own", async () => {
  const ui = {
    heading: (text: string) => ({ heading: text }), text: (text: string) => ({ text }),
    execute: (title: string, action: string, data = {}) => ({ title, action, data }), buttons: (actions: unknown[]) => ({ buttons: actions }),
  };
  const rows = await personalSettingsCardRows({ ownerId: MINE, source: "teams_settings", isShared: false }, ui) as Loose[];
  assert.equal(rows[0].heading, "My preferences");
  assert.deepEqual(rows.at(-1)!.buttons.map((button: Loose) => button.data.setting), [...PERSONAL_TOGGLES]);
  // A shared card shows them too: no preference is a secret.
  assert.equal((await personalSettingsCardRows({ ownerId: MINE, source: "googlechat_settings", isShared: true, publicCredentials: true }, ui)).length, rows.length);
  const context: Loose = { ownerId: MINE, isShared: true, publicCredentials: true, source: "googlechat_settings", state: {}, meta: {}, entry: { slug: "ps-card" } };
  context.authorize = async () => context;
  await handleCatalogAction("settings.personal.toggle", { setting: "personal.replyMentions", enabled: true }, context, ui);
  assert.equal((await store.getUser(MINE))?.replyMentions, true);
  assert.match(context.state.notice, /Mention me in replies is now on|Mention me in replies/);
  // A key is still refused on that card.
  await assert.rejects(handleCatalogAction("settings.personal.save", { personalComposioToken: TOKEN }, context, ui), /private browser settings/);
  assert.equal((await store.getUser(MINE))?.composioToken, "");
});

test("the voice providers offered are the ones this gateway set up: another is withheld, a stored one stays locked", async () => {
  const activity = door("activity", { accountId: MINE });
  const provider = async () => (await describeSettings({}, activity, { scope: "person", keys: ["personal.voice.provider"] }))[0];
  const stored = async () => (await store.getUser(MINE))?.voicePreferences?.provider;
  try {
    // Gemini set up, ChatGPT voice not: ChatGPT is neither offered nor accepted.
    saveSettings({ voiceCallsEnabled: true, geminiApiKey: "AIzaTestKey_0123456789abc", voiceChatgptEnabled: false });
    let view = await provider();
    assert.deepEqual(view.options!.map((option) => option.value), ["default", "gemini"]);
    assert.deepEqual(view.accepts, ["default", "gemini"]);
    assert.equal(view.editable, true);
    const refused = await change(activity, { "personal.voice.provider": "chatgpt" });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.deepEqual([refused.refusal.code, refused.refusal.key, refused.refusal.text], ["withheld", "personal.voice.provider", VOICE_PROVIDER_NOT_SET_UP]);
    assert.equal(await stored(), undefined, "nothing was stored");
    // Every door refuses it the same way: /my too.
    assert.match(await myCommandText({ actor: MINE, text: "/my voice-provider chatgpt" }), /not set up on this gateway/);
    // And the agent's door: a Claude or Codex turn calling change_setting gets the same refusal.
    const tools = new Map<string, (args: Loose) => Promise<Loose>>();
    registerSettingsTools({ registerTool: (name: string, _d: unknown, handler: (args: Loose) => Promise<Loose>) => tools.set(name, handler) } as never,
      { channelId: "C0PSVOICE", slug: "ps-voice", createdBy: MINE, threadKey: "1.000", origin: "slack_foreground", toolset: "full", principalTrusted: true,
        requireChannelAccess: async () => true, loadMeta: async () => ({ isDM: false, type: "channel" }),
        text: (message: string) => ({ content: [{ type: "text" as const, text: message }] }) } as never);
    const viaAgent = await tools.get("change_setting")!({ key: "personal.voice.provider", value: "chatgpt" });
    assert.match(viaAgent.content.map((entry: Loose) => entry.text).join("\n"), /not set up on this gateway/);
    assert.equal(await stored(), undefined, "the agent's door stored nothing either");
    // Once ChatGPT voice is set up it is offered and chosen.
    saveSettings({ voiceChatgptEnabled: true });
    assert.deepEqual((await provider()).options!.map((option) => option.value), ["default", "gemini", "chatgpt"]);
    assert.equal((await change(activity, { "personal.voice.provider": "chatgpt" })).ok, true);
    assert.equal(await stored(), "chatgpt");
    // Turned off again: the stored choice stays shown, locked, and is not offered as a choice.
    saveSettings({ voiceChatgptEnabled: false });
    view = await provider();
    assert.equal(view.value, "chatgpt");
    assert.deepEqual(view.options, [{ value: "default", label: "the gateway default" }, { value: "gemini", label: "gemini" }, { value: "chatgpt", label: "chatgpt", locked: true }]);
    assert.deepEqual(view.accepts, ["default", "gemini"]);
    assert.equal(view.editable, true, "the person may still move to a provider that is set up");
    // Saving the other voice preferences keeps it: resending the stored provider is no change.
    assert.equal((await change(activity, { "personal.voice.provider": "chatgpt", "personal.voice.style": "conversational" })).ok, true);
    assert.equal(await stored(), "chatgpt");
    // No provider set up at all: only the gateway default may be chosen.
    saveSettings({ voiceCallsEnabled: false });
    view = await provider();
    assert.deepEqual(view.options!.map((option) => [option.value, Boolean(option.locked)]), [["default", false], ["chatgpt", true]]);
    assert.deepEqual(view.accepts, ["default"]);
    assert.equal((await change(activity, { "personal.voice.provider": "default" })).ok, true);
    assert.equal(await stored(), "");
  } finally {
    saveSettings({ voiceCallsEnabled: false, geminiApiKey: "", voiceChatgptEnabled: false });
  }
});

test("the admin page saves a person's own settings with the rest of the record, or nothing at all", async () => {
  const { createUsersRouter } = await import("../src/web/routes/users.js") as unknown as { createUsersRouter(options?: Loose): unknown };
  const express = (await import("express")).default as unknown as (() => Loose) & { json(): unknown };
  const http = await import("node:http");
  const app = express();
  app.use(express.json());
  app.use("/api", createUsersRouter());
  const server = http.createServer(app as unknown as Parameters<typeof http.createServer>[0]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const put = async (user: string, body: Loose) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/users/${user}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return response.status;
  };
  try {
    // A new account is created with its reminders, as before the layer.
    const fresh = `U0PSNEW${Date.now()}`;
    assert.equal(await put(fresh, { name: "New", nudges: true }), 200);
    assert.deepEqual([(await store.getUser(fresh))?.name, (await store.getUser(fresh))?.nudges], ["New", true]);
    // An existing account: a refused personal change leaves the rest of the save unwritten.
    saveSettings({ composioMode: "sdk" });
    assert.equal(await put(MINE, { name: "Renamed", composioToken: TOKEN }), 400);
    assert.deepEqual([(await store.getUser(MINE))?.name, (await store.getUser(MINE))?.composioToken], ["Mine", ""]);
    saveSettings({ composioMode: "personal" });
    assert.equal(await put(MINE, { name: "Renamed", composioToken: TOKEN }), 200);
    assert.deepEqual([(await store.getUser(MINE))?.name, (await store.getUser(MINE))?.composioToken], ["Renamed", TOKEN]);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("the layer's only imports from above it stay leaves: the phrase parser imports nothing", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/gateway/voice/mute-words.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*(?:import|export)\s[^;]*\sfrom\s/m, "mute-words.ts is imported by the settings layer: it must stay a leaf");
  assert.doesNotMatch(source, /\bimport\s*\(/);
  const personal = await readFile(new URL("../src/gateway/settings/personal.ts", import.meta.url), "utf8");
  const imported = [...personal.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1]).filter((path) => path.includes("/voice/") || path.includes("/mcp/"));
  assert.deepEqual(imported.sort(), ["../../mcp/remote-mcp-registry.js", "../voice/mute-words.ts"]);
});
