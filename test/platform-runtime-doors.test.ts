// The Teams and Google Chat settings engine behind the settings layer: what the move added to
// what test/platform-runtime-doors-characterization.test.ts records. The layer repeats the
// engine's own admission before a session's rows are written, a write that finds other values
// than the change was planned on is refused, and the batch Apply is still one store write.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import type { SettingsDoorContext } from "../src/platforms/conversation-settings/door.ts";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const { buildTeamsSettings, createTeamsSettingsContext, handleTeamsSettings } = await import("../src/platforms/msteams/settings.js");
const { settingsDoor, runtimeChanges, prepareChannelRuntime, SETTINGS_MOVED } = await import("../src/platforms/conversation-settings/door.ts");
const { DoorResolved, resolvedByDoor } = await import("../src/gateway/settings/runtime.ts");
const { buildGoogleChatSettings, handleGoogleChatSettings } = await import("../src/platforms/googlechat/settings.js");
const { googleChatControlMessage } = await import("../src/platforms/googlechat/controls.js");
const { GoogleChatControlError } = await import("../src/platforms/googlechat/cards.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta, saveChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { setThreadRuntimeOverrides } = await import("../src/gateway/thread-engine.js");
const { getDb } = await import("../src/db/index.js");

type Json = Record<string, any>;
const SESSION = "session-1";
const ACCESS_CHANGED = "Your access to these settings has changed.";
const STORE_STALE = "Thread settings changed. Reopen General before applying your changes.";
const reset = () => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });

// A Codex sign-in license an administrator added and signed in (test/engine-licenses.test.js).
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signedInLicense(label: string): { id: string } {
  const license = (createLicense as unknown as (input: Record<string, string>) => { id: string })({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
  return license;
}

const db = () => getDb() as unknown as { prepare(sql: string): { all(...args: unknown[]): Json[]; get(...args: unknown[]): Json } };
const rows = (slug: string): Record<string, string> => Object.fromEntries(db()
  .prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(slug, SESSION).map((row) => [row.kind, row.value]));
const events = (slug: string): string[] => db().prepare("SELECT event FROM events WHERE slug = ? ORDER BY id").all(slug).map((row) => row.event)
  .filter((name) => ["channel_meta_changed", "channel_runtime_updated", "thread_runtime_updated", "thread_setting_changed"].includes(name));
const storeWrites = (): number => Number(db().prepare("SELECT version FROM channel_meta_version WHERE id = 1").get().version);

let sequence = 0;
// A Teams conversation an approved member who is not an admin opened Settings in.
async function conversation(meta: Json = {}) {
  const n = ++sequence, channelId = `msteams:19:runtime-layer-${n}@thread.v2`, owner = `29:runtime-member-${n}`;
  const isDM = Boolean(meta.isDM);
  const entry = await upsertChannelEntry(channelId, { name: `Runtime layer ${n}`, platform: "msteams", type: isDM ? "dm" : "channel", isDM });
  await saveChannelMeta(entry.slug, { channelId, platform: "msteams", isDM: false, access: "approved", manageAccess: "admins", allowBash: true, allowNetwork: false, engine: "claude", ...(isDM ? { dmUserId: owner } : {}), ...meta });
  await setUser(owner, { approved: true, isAdmin: false });
  const state: Json = { message: { conversationId: channelId, rawConversationId: channelId.slice(8), userId: owner, threadKey: "thread" }, entry, meta: await getChannelMeta(entry.slug), sessionKey: SESSION };
  const f = {
    slug: entry.slug as string, state, calls: 0,
    /** Runs inside every roster check, with its number since the card was shown. */
    onAuthorize: null as ((call: number) => Promise<void> | void) | null,
    context: ({ batch = true } = {}) => createTeamsSettingsContext(state, { connector: { botId: "28:bot", api: { listMembers: async () => [] } }, batch,
      authorize: async () => {
        f.calls += 1;
        await f.onAuthorize?.(f.calls);
        return { entry, meta: await getChannelMeta(entry.slug), userIsAdmin: false, userId: owner, members: [{ id: owner, name: "Member" }] };
      } }) as Json,
    async show() { const ctx = f.context(); await ctx.authorize(); state.tab = "general"; await buildTeamsSettings(ctx, "state"); f.calls = 0; },
    act: (action: string, data: Json = {}, options = {}) => handleTeamsSettings(action, data, f.context(options), "state"),
    access: () => Object.fromEntries(Object.entries(state.accessBaseline || {}).map(([field, value]) => [`access_${field}`, value])),
  };
  return f;
}
type Fixture = Awaited<ReturnType<typeof conversation>>;
const threadApply = (f: Fixture) => f.act("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "gpt-6.1-terra", thread_effort: "high", ...f.access() });
const channelApply = (f: Fixture) => f.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6.1-terra", channel_effort: "high", ...f.access() });

/**
 * Takes the person's access away inside the roster check number `at`, then applies. Returns the
 * refusal, or "" when that check came after the write.
 */
async function applyLosingAccessAt(at: number, apply: (f: Fixture) => Promise<unknown>): Promise<{ refusal: string; f: Fixture }> {
  const f = await conversation();
  await f.show();
  f.onAuthorize = async (call) => { if (call === at) await patchChannelMeta(f.slug, { access: "admins" }); };
  let refusal = "";
  try { await apply(f); } catch (error) { refusal = error instanceof Error ? error.message : String(error); }
  return { refusal, f };
}

test("a person whose access was removed after the card opened is refused at every check up to a session's write, the layer's own two included", async () => {
  reset();
  // The action's own check, the engine's two around its fresh read, and the settings layer's
  // admission when the change is prepared and again directly before the rows are written.
  const checksBeforeTheWrite = 5;
  for (let at = 1; at <= checksBeforeTheWrite; at += 1) {
    const { refusal, f } = await applyLosingAccessAt(at, threadApply);
    assert.equal(refusal, ACCESS_CHANGED, `check ${at}`);
    assert.deepEqual(rows(f.slug), {}, `check ${at}`);
    assert.deepEqual(events(f.slug), [], `check ${at}`);
  }
  // Access taken away after the write: the rows are stored, and the repaint is what refuses.
  const { refusal, f } = await applyLosingAccessAt(checksBeforeTheWrite + 1, threadApply);
  assert.equal(refusal, ACCESS_CHANGED);
  assert.deepEqual(rows(f.slug), { effort: "high", engine: "codex", model: "gpt-6.1-terra" });
  assert.deepEqual(events(f.slug), ["thread_setting_changed"]);
});

test("a person whose access was removed after the card opened is refused at every check up to a conversation's write", async () => {
  reset();
  // The action's own check, the settings layer's admission when the change is prepared, and the
  // audited write's own check; the write then judges the stored record once more.
  const checksBeforeTheWrite = 3;
  for (let at = 1; at <= checksBeforeTheWrite; at += 1) {
    const { refusal, f } = await applyLosingAccessAt(at, channelApply);
    assert.equal(refusal, ACCESS_CHANGED, `check ${at}`);
    assert.deepEqual([(await getChannelMeta(f.slug)).engine, (await getChannelMeta(f.slug)).model], ["claude", undefined], `check ${at}`);
    assert.deepEqual(events(f.slug), [], `check ${at}`);
  }
  const { f } = await applyLosingAccessAt(checksBeforeTheWrite + 1, channelApply);
  assert.deepEqual([(await getChannelMeta(f.slug)).engine, (await getChannelMeta(f.slug)).model], ["codex", "gpt-6.1-terra"]);
});

test("a person who left the conversation is refused in the roster check's own words, at the layer's last check too", async () => {
  reset();
  const f = await conversation();
  await f.show();
  // From the layer's last check on: the card that would report the refusal is not built for them either.
  f.onAuthorize = (call) => { if (call >= 5) throw new Error("You are no longer a member of this conversation."); };
  await assert.rejects(threadApply(f), /^Error: You are no longer a member of this conversation\.$/);
  assert.deepEqual(rows(f.slug), {});
  assert.deepEqual(events(f.slug), []);
});

// A Google Chat space an approved member who is not an admin opened Settings in.
async function chatConversation() {
  const n = ++sequence, channelId = `gchat:spaces/runtime-layer-${n}`, owner = `runtime-member-${n}@example.com`;
  const entry = await upsertChannelEntry(channelId, { name: `Runtime layer ${n}`, platform: "googlechat", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId, platform: "googlechat", isDM: false, access: "approved", manageAccess: "admins", allowBash: true, allowNetwork: false, engine: "codex" });
  await setUser(owner, { approved: true, isAdmin: false, googleChatUserName: `users/runtime-layer-${n}` });
  const state: Json = { message: { conversationId: channelId, rawConversationId: channelId.slice(6), userId: owner, threadKey: "thread", raw: { senderName: `users/runtime-layer-${n}` } }, entry, meta: await getChannelMeta(entry.slug), sessionKey: SESSION };
  const f = {
    slug: entry.slug as string, calls: 0,
    onAuthorize: null as ((call: number) => Promise<void> | void) | null,
    options: { connector: { botUserId: "users/bot", api: { listMembers: async () => [] } },
      authorize: async () => {
        f.calls += 1;
        await f.onAuthorize?.(f.calls);
        return { entry, meta: await getChannelMeta(entry.slug), userIsAdmin: false, userId: owner, members: [{ id: owner, name: "Member" }] };
      } },
    async show() { await buildGoogleChatSettings(state, "state", f.options); f.calls = 0; },
    act: (action: string, data: Json = {}) => handleGoogleChatSettings(action, data, state, "state", f.options),
  };
  return f;
}

test("Google Chat: at every roster check of a change, a refusal is shown in its own words and a failed request to the chat system is kept from the conversation", async () => {
  reset();
  // What Google Chat answers when the error is nothing a person should read (googlechat/controls.js).
  const KEPT = googleChatControlMessage(new TypeError("anything"));
  const LEFT = "Google Chat space membership could not be confirmed.";
  const thrown = [
    // Failed requests and system errors: their text names hosts, paths and response bodies.
    { name: "a failed token request", make: () => Object.assign(new Error("Google token request failed (503): upstream connect error at /srv/gateway/config"), { status: 503 }), shown: KEPT },
    { name: "a failed read", make: () => Object.assign(new Error("EIO: i/o error, open '/srv/gateway/gateway.db'"), { code: "EIO" }), shown: KEPT },
    { name: "a failed fetch", make: () => new TypeError("fetch failed"), shown: KEPT },
    // The roster check's own refusal (googlechat/workspace-access.js), and the engine's.
    { name: "the person left the space", make: () => Object.assign(new GoogleChatControlError(LEFT), { code: "access_refused" }), shown: LEFT },
    { name: "access removed", make: () => new Error(ACCESS_CHANGED), shown: ACCESS_CHANGED },
  ];
  // The roster checks up to the write: the action's own, the engine's (two around a session's
  // fresh read; the audited write's own for a conversation) and the settings layer's admission
  // (when a session's change is prepared and again before its rows are written; when a
  // conversation's default is planned).
  for (const [scope, checksBeforeTheWrite] of [["thread", 5], ["channel", 3]] as const) {
    for (let at = 1; at <= checksBeforeTheWrite; at += 1) {
      for (const { name, make, shown } of thrown) {
        const f = await chatConversation();
        await f.show();
        const error = make();
        f.onAuthorize = (call) => { if (call === at) throw error; };
        let caught: unknown = null;
        try { await f.act("settings.runtime", { scope, field: "effort", [`${scope}_effort`]: "high" }); } catch (reason) { caught = reason; }
        // The very error the roster check threw: its class and its marks decide what is shown.
        assert.equal(caught, error, `${scope}, check ${at}: ${name}`);
        assert.equal(googleChatControlMessage(caught), shown, `${scope}, check ${at}: ${name}`);
        assert.deepEqual([rows(f.slug), (await getChannelMeta(f.slug)).effort, events(f.slug)], [{}, undefined, []], `${scope}, check ${at}: ${name}`);
      }
    }
    // Without a failing check the same action saves.
    const f = await chatConversation();
    await f.show();
    await f.act("settings.runtime", { scope, field: "effort", [`${scope}_effort`]: "high" });
    assert.equal(scope === "thread" ? rows(f.slug).effort : (await getChannelMeta(f.slug)).effort, "high");
  }
});

test("an error that is no refusal reaches the layer's caller marked, so Google Chat keeps its text from the conversation", async () => {
  // Thrown inside the layer by something that is not a refusal of it, the error arrives as its
  // message alone: the door marks it instead of passing a system error off as guidance. (Here a
  // hand-over that is no selection; the engine's own checks refuse what a person can submit
  // before the layer, in words a person reads.)
  reset();
  const f = await chatConversation();
  const ctx: Json = { ownerId: "nobody@example.com", channelId: `gchat:spaces/${f.slug}`, entry: { slug: f.slug }, meta: await getChannelMeta(f.slug), userIsAdmin: true, userIsApproved: true, source: "googlechat_settings", publicCredentials: true };
  ctx.authorize = async () => ctx;
  const refused = await prepareChannelRuntime(ctx as SettingsDoorContext, [{ key: "runtime.license", value: resolvedByDoor("not a selection") }]).then(() => null, (error) => error);
  assert.deepEqual([refused?.message, refused?.code], ["A selection a door resolved names its license: { engine, licensePool }.", "settings_write_failed"]);
  assert.equal(googleChatControlMessage(refused), googleChatControlMessage(new TypeError("anything")));
});

test("the batch Apply is still one store write: the conversation's runtime and its access together, one audit row", async () => {
  reset();
  const f = await conversation({ manageAccess: "members" });
  await f.show();
  const before = storeWrites();
  // A manager keeps skill model swap; Auto and Allow network are an organization admin's
  // (src/gateway/settings/posture.ts): the card offers a manager no control for them, and a
  // submission naming them anyway saves nothing at all.
  await f.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6.1-terra", channel_effort: "high", ...f.access(), access_autoMode: "on", access_allowNetwork: "on" });
  assert.equal(storeWrites() - before, 0);
  assert.match(String(f.state.notice), /^Not saved: That access setting was not on this card\./);
  assert.deepEqual(events(f.slug), []);
  await f.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6.1-terra", channel_effort: "high", ...f.access(), access_skillRuntimeSwap: "on" });
  assert.equal(storeWrites() - before, 1);
  const meta = await getChannelMeta(f.slug);
  assert.deepEqual([meta.engine, meta.licensePool, meta.model, meta.effort, meta.skillRuntimeSwap, Boolean(meta.autoMode), meta.allowNetwork], ["codex", "", "gpt-6.1-terra", "high", true, false, false]);
  // One audited write, the engine's own event, and no session row: nothing of a session changed.
  assert.deepEqual(events(f.slug), ["channel_meta_changed"]);
  assert.equal(f.state.notice, "Channel defaults and access saved. Applies to the next turn.");
});

test("a direct message that takes its model from a template: an effort that fits that model is saved, as before the layer", async () => {
  // The template's model takes "none"; the license's default model does not. The engine's form
  // judges the effort on the model that will run, and the layer stores it as judged.
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.2-sol",
    dmTemplates: { user: { engine: "codex", model: "gpt-6.1-terra" } } });
  for (const batch of [true, false]) {
    const f = await conversation({ isDM: true, template: "user", engine: "" });
    await f.show();
    await f.act("settings.runtime.apply", { scope: "channel", channel_engine: "__default__", channel_model: "__default__", channel_effort: "none", ...f.access() }, { batch });
    const meta = await getChannelMeta(f.slug);
    assert.deepEqual([meta.engine, meta.model, meta.effort], ["", "", "none"], `batch ${batch}: ${f.state.notice}`);
    // An effort no model of the license takes is still refused by the engine's own check, in its words.
    const refused = f.act("settings.runtime.apply", { scope: "channel", channel_engine: "__default__", channel_model: "__default__", channel_effort: "warp", ...f.access() }, { batch });
    if (batch) { await refused; assert.equal(f.state.notice, "Not saved: That effort is not supported by the selected model. Nothing was written."); }
    else await assert.rejects(refused, /^Error: That effort is not supported by the selected model\.$/);
    assert.equal((await getChannelMeta(f.slug)).effort, "none");
  }
  saveSettings({ dmTemplates: {} });
});

test("a harness named with no license step takes over the license the level above runs on, with any license beside it", async () => {
  // The gateway default: a license an administrator added, then any other license of the harness.
  reset();
  const spare = signedInLicense("Spare");
  saveSettings({ engine: spare.id, enginePool: "any" });
  const f = await conversation({ engine: "" });
  await f.show();
  await f.act("settings.runtime", { scope: "thread", field: "engine", thread_engine: "codex" }, { batch: false });
  assert.deepEqual(rows(f.slug), { engine: spare.id, license_pool: "any" });
  await f.act("settings.runtime", { scope: "channel", field: "engine", channel_engine: "codex" }, { batch: false });
  const meta = await getChannelMeta(f.slug);
  assert.deepEqual([meta.engine, meta.licensePool], [spare.id, "any"]);
  reset();
});

test("one field at a time: a write that finds other values than it was planned on is refused, and overwrites nothing", async () => {
  reset();
  // The conversation's model changes between the plan and the write (inside the write's own roster check).
  const channel = await conversation({ engine: "codex", model: "gpt-6.1-terra" });
  await channel.show();
  channel.onAuthorize = async (call) => { if (call === 3) await patchChannelMeta(channel.slug, { model: "gpt-6.2-sol" }); };
  await assert.rejects(channel.act("settings.runtime", { scope: "channel", field: "effort", channel_effort: "high" }, { batch: false }), new RegExp(`^Error: ${SETTINGS_MOVED}$`));
  const meta = await getChannelMeta(channel.slug);
  assert.deepEqual([meta.model, meta.effort], ["gpt-6.2-sol", undefined]);
  assert.deepEqual(events(channel.slug), []);

  // A session's rows change after the layer planned on them (inside its last admission check).
  const session = await conversation({ engine: "codex" });
  await session.show();
  session.onAuthorize = (call) => { if (call === 5) setThreadRuntimeOverrides(session.slug, SESSION, { model: "gpt-6.2-sol" }); };
  await assert.rejects(session.act("settings.runtime", { scope: "thread", field: "effort", thread_effort: "high" }, { batch: false }), new RegExp(`^Error: ${STORE_STALE}$`));
  assert.deepEqual(rows(session.slug), { model: "gpt-6.2-sol" });
  assert.deepEqual(events(session.slug), []);
});

test("the door the settings layer is handed: who acts, where the change is seen, and what this engine keeps", async () => {
  const authorized: Json = { ownerId: "29:someone", channelId: "msteams:19:door@thread.v2", entry: { slug: "door" }, meta: { access: "approved" }, userIsAdmin: false, userIsApproved: true };
  const ctx = { ...authorized, authorize: async () => ctx } as SettingsDoorContext;
  const door = settingsDoor(ctx);
  assert.deepEqual([door.door, door.source, door.surface, door.actor], ["menu", "teams_settings", "private", { accountId: "29:someone", principal: "person", trusted: true }]);
  // No rule of its own rides on the door: what it resolved is handed over as resolved (runtimeChanges).
  assert.equal("preserve" in door, false);
  assert.equal(door.announce, undefined);
  await door.admission();
  // A card other people can see is a shared surface, under the surface's own audit label.
  assert.deepEqual(["surface", "source"].map((key) => (settingsDoor({ ...ctx, publicCredentials: true, source: "googlechat_settings" }) as Json)[key]), ["shared", "googlechat_settings"]);
  assert.equal(settingsDoor({ ...ctx, isShared: true }).surface, "shared");
  // Admission is the roster check, then the conversation's access as it stands, each in its own words.
  await assert.rejects(settingsDoor({ ...ctx, authorize: async () => { throw new Error(ACCESS_CHANGED); } }).admission(), new RegExp(ACCESS_CHANGED));
  const locked = { ...ctx, meta: { access: "admins" } } as SettingsDoorContext;
  await assert.rejects(settingsDoor({ ...locked, authorize: async () => locked }).admission(), /You are no longer authorized to use this conversation\./);

  // What the engine resolved, handed over as resolved (the layer's one hand-over): the selection
  // whole — no license follows the level above; otherwise the license to run on and "any" or the
  // ones to move to (a session row's stored text too) — and the model and effort beside it.
  const values = (next: Json) => runtimeChanges(next as never).map(({ key, value }) => [key.slice(8), (value as { value: unknown }).value]);
  assert.ok(runtimeChanges({ engine: "", licensePool: "", model: "", effort: "" }).every(({ value }) => value instanceof DoorResolved));
  assert.deepEqual(values({ engine: "", licensePool: "any", model: "", effort: "" }), [["license", { engine: "", licensePool: "" }], ["model", ""], ["effort", ""]]);
  assert.deepEqual(values({ engine: "codex", licensePool: '["codex-lic-00000001"]', model: "gpt-6.1-terra", effort: "HIGH" }), [["license", { engine: "codex", licensePool: '["codex-lic-00000001"]' }], ["model", "gpt-6.1-terra"], ["effort", "HIGH"]]);
  assert.deepEqual(values({ engine: "claude", licensePool: "any", model: "", effort: "" }), [["license", { engine: "claude", licensePool: "any" }], ["model", ""], ["effort", ""]]);
});
