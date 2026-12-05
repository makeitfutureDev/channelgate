// What the Teams and Google Chat settings engine stores, logs and says when a person changes what
// a conversation or one session runs on: harness, license, model and effort. Recorded BEFORE the
// engine's writes were re-pointed at the settings layer (src/gateway/settings/), and kept as the
// contract of that move: the stored conversation fields, the session's `thread_overrides` rows,
// the audit events and the notice a person reads must stay as they are here. An edit to an
// expected value in this file is a behaviour change, never a refactor. The move itself added one
// thing, and nothing else in this file changed with it: a session's change now also writes the
// layer's `thread_setting_changed` row (`sessionChanged` below).
//
// The doors recorded: the Teams settings window's batch Apply (to the conversation, with and
// without access changes in the same Apply, and to the thread), the combined Apply of a card that
// saves one scope (Google Chat), the single-field `settings.runtime` action (cards posted before
// the combined form, and the typed Google Chat `/settings` commands), `settings.thread.reset`,
// both stale refusals, the Google Chat model dialog, and the Teams `/model` card.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { buildTeamsSettings, createTeamsSettingsContext, handleTeamsSettings } = await import("../src/platforms/msteams/settings.js");
const { handleGeneral, generalRuntimeScopes } = await import("../src/platforms/msteams/settings-general.js");
const { createTeamsControls } = await import("../src/platforms/msteams/controls.js");
const { createGoogleChatControls } = await import("../src/platforms/googlechat/controls.js");
const { handleGoogleChatSettings, buildGoogleChatSettings } = await import("../src/platforms/googlechat/settings.js");
const { createGoogleChatModelDialog } = await import("../src/platforms/googlechat/model-dialog.ts");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { makeInbound } = await import("../src/platforms/inbound.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta, saveChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { setThreadRuntimeOverrides } = await import("../src/gateway/thread-engine.js");
const { getDb } = await import("../src/db/index.js");

type Json = Record<string, any>;
type Rows = Record<string, string>;
type Recorded = { error?: string; notice: string; channel: Json; thread: Rows; events: Json[] };

const SESSION = "session-1";
const BASELINE_STALE = "These settings changed. Reopen General before applying your changes.";
const STORE_STALE = "Thread settings changed. Reopen General before applying your changes.";

// A Codex sign-in license an administrator added and signed in (test/engine-licenses.test.js).
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signedInLicense(label: string): { id: string } {
  const license = (createLicense as unknown as (input: Record<string, string>) => { id: string })({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
  return license;
}
// One license per harness: what every install has before an administrator adds any.
const reset = (extra: Json = {}) => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol", ...extra });
// Codex with three licenses: its own sign-in, "Work" and "Spare". Their ids are random, so a
// record names them <work> and <spare>.
let named: [string, string][] = [];
function severalLicenses() {
  reset();
  const work = signedInLicense("Work"), spare = signedInLicense("Spare");
  named = [[work.id, "<work>"], [spare.id, "<spare>"]];
  return { work, spare };
}
const anonymous = <T>(value: T): T => JSON.parse(named.reduce((text, [id, name]) => text.replaceAll(id, name), JSON.stringify(value)));

const db = () => getDb() as unknown as { prepare(sql: string): { all(...args: unknown[]): Json[]; get(...args: unknown[]): Json; run(...args: unknown[]): unknown } };
const rows = (slug: string, sessionKey = SESSION): Rows => Object.fromEntries(db()
  .prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(slug, sessionKey).map((row) => [row.kind, row.value]));
const lastEvent = (): number => Number(db().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
const storeWrites = (): number => Number(db().prepare("SELECT version FROM channel_meta_version WHERE id = 1").get().version);
const RUNTIME_EVENTS = ["channel_meta_changed", "channel_runtime_updated", "thread_runtime_updated", "thread_setting_changed"];
// The audit rows of one action, without their time. Every row names the fixture's conversation
// and its acting account in its own columns; that is checked here and left out of the record.
function eventsSince(mark: number, f: { channelId: string; slug: string; owner: string }): Json[] {
  return db().prepare("SELECT event, channel, author, slug, data FROM events WHERE id > ? ORDER BY id").all(mark)
    .filter((row) => RUNTIME_EVENTS.includes(row.event))
    .map((row) => {
      assert.deepEqual([row.channel, row.slug, row.author], [f.channelId, f.slug, f.owner], row.event);
      const data = row.data ? JSON.parse(row.data) : {};
      // The settings audit names the acting account a second time; checked, then left out.
      if ("actor" in data) { assert.equal(data.actor, f.owner, row.event); delete data.actor; }
      return { event: row.event, ...data };
    });
}
// The audit row of one write of a conversation's record: what changed, and the changed keys.
const metaChanged = (source: string, changes: Json): Json => ({ event: "channel_meta_changed", source, keys: Object.keys(changes), changes });
// The row the settings layer writes for one change to a session, with the values it moved. It is
// the one addition to what this file recorded before these doors went behind the layer: until
// then a session's change through them left only `thread_runtime_updated`, which names fields.
const sessionChanged = (source: string, ...changed: [string, unknown, unknown][]): Json =>
  ({ event: "thread_setting_changed", thread: SESSION, door: "menu", source, changed: changed.map(([setting, from, to]) => ({ key: `runtime.${setting}`, from, to })) });
const RUNTIME_KEYS = ["engine", "licensePool", "model", "effort"];
const runtimeOf = (meta: Json | null, also: string[] = []): Json => Object.fromEntries([...RUNTIME_KEYS, ...also].filter((key) => meta && meta[key] !== undefined).map((key) => [key, meta![key]]));

interface Fixture {
  channelId: string; slug: string; owner: string; entry: Json; state: Json;
  /** Runs on every roster check of the door, with its number since the last `record`. */
  onAuthorize: ((call: number) => Promise<void> | void) | null;
  authorize: (...args: any[]) => Promise<any>;
  record(run: () => Promise<unknown>, also?: string[]): Promise<Recorded>;
}

let sequence = 0;
async function conversation(platform: "msteams" | "googlechat", meta: Json = {}, { admin = true } = {}): Promise<Fixture> {
  const n = ++sequence;
  const channelId = platform === "msteams" ? `msteams:19:runtime-doors-${n}@thread.v2` : `gchat:spaces/runtime-doors-${n}`;
  const owner = platform === "msteams" ? `29:runtime-owner-${n}` : `runtime-owner-${n}@example.com`;
  const isDM = Boolean(meta.isDM);
  const entry = await upsertChannelEntry(channelId, { name: `Runtime doors ${n}`, platform, type: isDM ? "dm" : "channel", isDM });
  await saveChannelMeta(entry.slug, { channelId, platform, isDM: false, access: "approved", manageAccess: "admins", allowBash: true, allowNetwork: false, engine: "claude", ...(isDM ? { dmUserId: owner } : {}), ...meta });
  await setUser(owner, { approved: true, isAdmin: admin, ...(platform === "googlechat" ? { googleChatUserName: `users/runtime-${n}` } : {}) });
  const state: Json = { message: { conversationId: channelId, rawConversationId: channelId.replace(/^[a-z]+:/, ""), userId: owner, threadKey: "thread", raw: { senderName: `users/runtime-${n}` } }, entry, meta: await getChannelMeta(entry.slug), sessionKey: SESSION };
  let calls = 0;
  const f: Fixture = {
    channelId, slug: entry.slug, owner, entry, state, onAuthorize: null,
    // What a workspace check answers: the conversation as stored now and its roster.
    authorize: async () => {
      calls += 1;
      await f.onAuthorize?.(calls);
      return { entry, meta: await getChannelMeta(entry.slug), userIsAdmin: admin, userId: owner, members: [{ id: owner, name: "Owner" }, { id: "peer", name: "Peer" }] };
    },
    async record(run, also = []) {
      const mark = lastEvent();
      calls = 0;
      delete state.notice;
      let error = "";
      try { await run(); } catch (thrown) { error = thrown instanceof Error ? thrown.message : String(thrown); }
      f.onAuthorize = null;
      return anonymous({ ...(error ? { error } : {}), notice: String(state.notice ?? ""), channel: runtimeOf(await getChannelMeta(entry.slug), also), thread: rows(entry.slug), events: eventsSince(mark, f) });
    },
  };
  return f;
}

const connector = { botId: "28:bot", botUserId: "users/bot", api: { listMembers: async () => [] } };
// The Teams settings window (`batch`) or a Teams card that saves as it always did.
function teamsDoor(f: Fixture, { batch = true } = {}) {
  const context = () => createTeamsSettingsContext(f.state, { connector, authorize: f.authorize, batch }) as Json;
  return {
    context,
    /** Renders General the way the window does: this is what records the card's baseline. */
    async show() { const ctx = context(); await ctx.authorize(); f.state.tab = "general"; return buildTeamsSettings(ctx, "state"); },
    act: (action: string, data: Json = {}) => handleTeamsSettings(action, data, context(), "state"),
    /** The access controls as the card shows them, which a batch Apply submits along. */
    access: (changed: Json = {}) => ({ ...Object.fromEntries(Object.entries(f.state.accessBaseline || {}).map(([field, value]) => [`access_${field}`, value])), ...changed }),
  };
}
function chatDoor(f: Fixture) {
  const options = { connector, authorize: f.authorize };
  return {
    show: () => buildGoogleChatSettings(f.state, "state", options),
    act: (action: string, data: Json = {}) => handleGoogleChatSettings(action, data, f.state, "state", options),
  };
}

// ── The Teams settings window: one Apply per scope ────────────────────────────────────────────

test("Teams batch Apply to channel: runtime alone, runtime with access in the same Apply, access alone", async () => {
  reset();
  const f = await conversation("msteams"), door = teamsDoor(f);
  await door.show();
  const before = storeWrites();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6-sol", channel_effort: "high", ...door.access() })), {
    notice: "Channel defaults saved. Applies to the next turn.",
    channel: { engine: "codex", licensePool: "", model: "gpt-6-sol", effort: "high" },
    thread: {},
    events: [
      metaChanged("teams_settings", { engine: { from: "claude", to: "codex" }, model: { from: null, to: "gpt-6-sol" }, effort: { from: null, to: "high" } }),
      { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" },
    ],
  });
  assert.equal(storeWrites() - before, 1);

  // Runtime and access together are ONE write of the conversation's record and one audit row.
  await door.show();
  const together = storeWrites();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "claude", channel_model: "__default__", channel_effort: "__default__", ...door.access({ access_autoMode: "on", access_access: "admins" }) }), ["autoMode", "access"]), {
    notice: "Channel defaults and access saved. Applies to the next turn.",
    channel: { engine: "claude", licensePool: "", model: "", effort: "", autoMode: true, access: "admins" },
    thread: {},
    events: [
      metaChanged("teams_settings", { autoMode: { from: null, to: true }, engine: { from: "codex", to: "claude" }, model: { from: "gpt-6-sol", to: "" }, effort: { from: "high", to: "" }, access: { from: "approved", to: "admins" } }),
      { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool", "access", "autoMode"], via: "teams_settings" },
    ],
  });
  assert.equal(storeWrites() - together, 1);

  // Access alone leaves the runtime fields as they are and names only what it changed.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "claude", channel_model: "__default__", channel_effort: "__default__", ...door.access({ access_autoMode: "off" }) }), ["autoMode"]), {
    notice: "Channel access saved. Applies to the next turn.",
    channel: { engine: "claude", licensePool: "", model: "", effort: "", autoMode: false },
    thread: {},
    events: [
      metaChanged("teams_settings", { autoMode: { from: true, to: false } }),
      { event: "channel_runtime_updated", fields: ["autoMode"], via: "teams_settings" },
    ],
  });

  // Nothing changed: nothing is written and nothing is logged.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "claude", channel_model: "__default__", channel_effort: "__default__", ...door.access() })), {
    notice: "No General changes for the channel.", channel: { engine: "claude", licensePool: "", model: "", effort: "" }, thread: {}, events: [],
  });
});

test("Teams batch Apply to thread: the session's rows, and access changes are refused there", async () => {
  reset();
  const f = await conversation("msteams"), door = teamsDoor(f);
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "gpt-6-sol", thread_effort: "high", ...door.access() })), {
    notice: "Thread overrides saved. Applies to the next turn.",
    channel: { engine: "claude" },
    thread: { effort: "high", engine: "codex", model: "gpt-6-sol" },
    events: [sessionChanged("teams_settings", ["harness", "", "codex"], ["license", [], ["codex"]], ["model", "", "gpt-6-sol"], ["effort", "", "high"]), { event: "thread_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" }],
  });

  // The harness follows the conversation again; the model and effort chosen for it stay.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "__default__", thread_model: "opus", thread_effort: "low", ...door.access() })), {
    notice: "Thread overrides saved. Applies to the next turn.",
    channel: { engine: "claude" },
    thread: { effort: "low", model: "opus" },
    events: [sessionChanged("teams_settings", ["harness", "codex", ""], ["license", ["codex"], []], ["model", "gpt-6-sol", "opus"], ["effort", "high", "low"]), { event: "thread_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" }],
  });

  // A changed access control beside Apply to thread: refused in words on the repainted card.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "__default__", thread_effort: "__default__", ...door.access({ access_autoMode: "on" }) }), ["autoMode"]), {
    notice: "Not saved: Access settings apply to the whole conversation. Use Apply to channel, or discard General changes before applying to the thread. Nothing was written.",
    channel: { engine: "claude" }, thread: { effort: "low", model: "opus" }, events: [],
  });
  // A model of another harness, and an effort the model does not have: the door's own words.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "opus", thread_effort: "__default__", ...door.access() })), {
    notice: "Not saved: That model does not belong to the selected engine. Nothing was written.",
    channel: { engine: "claude" }, thread: { effort: "low", model: "opus" }, events: [],
  });
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "claude", thread_model: "opus", thread_effort: "ultra", ...door.access() })), {
    notice: "Not saved: That effort is not supported by the selected model. Nothing was written.",
    channel: { engine: "claude" }, thread: { effort: "low", model: "opus" }, events: [],
  });
  // Nothing changed.
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "__default__", thread_model: "opus", thread_effort: "low", ...door.access() })), {
    notice: "No General changes for this thread.", channel: { engine: "claude" }, thread: { effort: "low", model: "opus" }, events: [],
  });
});

test("clearing a conversation's harness with a model of the harness it is handed to", async () => {
  reset();
  const f = await conversation("msteams", { engine: "codex", model: "gpt-6-sol", effort: "ultra" }), door = teamsDoor(f);
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "__default__", channel_model: "opus", channel_effort: "high", ...door.access() })), {
    notice: "Channel defaults saved. Applies to the next turn.",
    channel: { engine: "", licensePool: "", model: "opus", effort: "high" },
    thread: {},
    events: [
      metaChanged("teams_settings", { engine: { from: "codex", to: "" }, model: { from: "gpt-6-sol", to: "opus" }, effort: { from: "ultra", to: "high" } }),
      { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" },
    ],
  });
});

// ── A card that saves one scope at a time (Google Chat) ───────────────────────────────────────

test("the combined Apply of a card without a batch: both scopes, under the card's own source", async () => {
  reset();
  const f = await conversation("googlechat"), door = chatDoor(f);
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6-sol", channel_effort: "high" })), {
    notice: "Channel defaults updated. Applies to the next turn.",
    channel: { engine: "codex", licensePool: "", model: "gpt-6-sol", effort: "high" },
    thread: {},
    events: [
      metaChanged("googlechat_settings", { engine: { from: "claude", to: "codex" }, model: { from: null, to: "gpt-6-sol" }, effort: { from: null, to: "high" } }),
      { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool"] },
    ],
  });
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "claude", thread_model: "opus", thread_effort: "__default__" })), {
    notice: "Thread overrides updated. Applies to the next turn.",
    channel: { engine: "codex", licensePool: "", model: "gpt-6-sol", effort: "high" },
    thread: { engine: "claude", model: "opus" },
    events: [sessionChanged("googlechat_settings", ["harness", "", "claude"], ["license", [], ["claude"]], ["model", "", "opus"]), { event: "thread_runtime_updated", fields: ["engine", "model", "effort", "licensePool"] }],
  });
});

// ── One field at a time ───────────────────────────────────────────────────────────────────────

test("the single-field action for harness, model and effort at both scopes", async () => {
  reset();
  const f = await conversation("msteams", { engine: "codex", model: "gpt-6-sol", effort: "ultra" }), door = teamsDoor(f, { batch: false });
  const field = (scope: string, name: string, value: string) => f.record(() => door.act("settings.runtime", { scope, field: name, [`${scope}_${name}`]: value }));
  const event = (scope: string, name: string) => ({ event: `${scope}_runtime_updated`, field: name });

  // The session: a harness, then a model and an effort of it.
  assert.deepEqual(await field("thread", "engine", "claude"), { notice: "Current session engine updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { engine: "claude" }, events: [sessionChanged("teams_settings", ["harness", "", "claude"], ["license", [], ["claude"]]), event("thread", "engine")] });
  assert.deepEqual(await field("thread", "model", "opus"), { notice: "Current session model updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { engine: "claude", model: "opus" }, events: [sessionChanged("teams_settings", ["model", "", "opus"]), event("thread", "model")] });
  assert.deepEqual(await field("thread", "effort", "high"), { notice: "Current session effort updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "high", engine: "claude", model: "opus" }, events: [sessionChanged("teams_settings", ["effort", "", "high"]), event("thread", "effort")] });
  // Another harness drops the model that does not belong to it and keeps the effort that fits.
  assert.deepEqual(await field("thread", "engine", "codex"), { notice: "Current session engine updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "high", engine: "codex" }, events: [sessionChanged("teams_settings", ["harness", "claude", "codex"], ["license", ["claude"], ["codex"]], ["model", "opus", ""]), event("thread", "engine")] });
  // A model or an effort alone never pins a session that follows the conversation.
  setThreadRuntimeOverrides(f.slug, SESSION, {});
  assert.deepEqual(await field("thread", "model", "gpt-6.2-sol"), { notice: "Current session model updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { model: "gpt-6.2-sol" }, events: [sessionChanged("teams_settings", ["model", "", "gpt-6.2-sol"]), event("thread", "model")] });
  assert.deepEqual(await field("thread", "effort", "max"), { notice: "Current session effort updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "max", model: "gpt-6.2-sol" }, events: [sessionChanged("teams_settings", ["effort", "", "max"]), event("thread", "effort")] });
  assert.deepEqual(await field("thread", "model", "__default__"), { notice: "Current session model updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "max" }, events: [sessionChanged("teams_settings", ["model", "gpt-6.2-sol", ""]), event("thread", "model")] });
  // Refused in the door's words, nothing stored.
  assert.deepEqual(await field("thread", "model", "opus"), { error: "That model does not belong to the selected engine.", notice: "",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "max" }, events: [] });
  assert.deepEqual(await field("thread", "effort", "bogus"), { error: "That effort is not supported by the selected model.", notice: "",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "max" }, events: [] });

  // The conversation: the same three fields, each one audited write.
  const changed = (changes: Json) => metaChanged("teams_settings", changes);
  assert.deepEqual(await field("channel", "effort", "high"), { notice: "Channel default effort updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6-sol", effort: "high" }, thread: { effort: "max" }, events: [changed({ effort: { from: "ultra", to: "high" } }), event("channel", "effort")] });
  assert.deepEqual(await field("channel", "model", "gpt-6.2-sol"), { notice: "Channel default model updated. Applies to the next turn.",
    channel: { engine: "codex", model: "gpt-6.2-sol", effort: "high" }, thread: { effort: "max" }, events: [changed({ model: { from: "gpt-6-sol", to: "gpt-6.2-sol" } }), event("channel", "model")] });
  assert.deepEqual(await field("channel", "engine", "claude"), { notice: "Channel default engine updated. Applies to the next turn.",
    channel: { engine: "claude", licensePool: "", model: "", effort: "high" }, thread: { effort: "max" }, events: [changed({ engine: { from: "codex", to: "claude" }, model: { from: "gpt-6.2-sol", to: "" } }), event("channel", "engine")] });
  assert.deepEqual(await field("channel", "engine", "__default__"), { notice: "Channel default engine updated. Applies to the next turn.",
    channel: { engine: "", licensePool: "", model: "", effort: "high" }, thread: { effort: "max" }, events: [changed({ engine: { from: "claude", to: "" } }), event("channel", "engine")] });
  assert.deepEqual(await field("channel", "model", "gpt-6-sol"), { error: "That model does not belong to the selected engine.", notice: "",
    channel: { engine: "", licensePool: "", model: "", effort: "high" }, thread: { effort: "max" }, events: [] });
});

test("what survives a switch: the effort is judged on the next model or the license's default, never on the conversation's model", async () => {
  // gpt-6.2-sol has no effort `none`; gpt-6-sol, the license's default here, has it.
  reset();
  const kept = await conversation("msteams", { engine: "codex", model: "gpt-6.2-sol" }), keptDoor = teamsDoor(kept, { batch: false });
  setThreadRuntimeOverrides(kept.slug, SESSION, { effort: "none" });
  assert.deepEqual((await kept.record(() => keptDoor.act("settings.runtime", { scope: "thread", field: "engine", thread_engine: "codex" }))).thread, { effort: "none", engine: "codex" });

  // The other way round: the conversation's model has it, the license's default has not.
  reset({ defaultCodexModel: "gpt-6.2-sol" });
  const dropped = await conversation("msteams", { engine: "codex", model: "gpt-6-sol" }), droppedDoor = teamsDoor(dropped, { batch: false });
  setThreadRuntimeOverrides(dropped.slug, SESSION, { effort: "none" });
  assert.deepEqual((await dropped.record(() => droppedDoor.act("settings.runtime", { scope: "thread", field: "engine", thread_engine: "codex" }))).thread, { engine: "codex" });
  reset();
});

// ── Typed Google Chat settings ────────────────────────────────────────────────────────────────

test("Google Chat /settings [thread|channel] harness|license|model|effort <value>", async () => {
  severalLicenses();
  const f = await conversation("googlechat", { engine: "codex" });
  const replies: string[] = [];
  const controls = (createGoogleChatControls as (options: Json) => Json)({ connector: { ...connector, capabilities: { buttons: true, modals: false }, postCard: async () => ({ messageId: "card" }), updateCard: async () => {} },
    authorize: f.authorize, publicUrl: () => "https://gateway.example", log: { warn() {} } });
  const typed = (text: string) => f.record(async () => {
    const state = { message: { ...f.state.message, text }, entry: f.entry, meta: {}, sessionKey: SESSION, reply: async (value: string) => { replies.push(value); } };
    assert.equal(await controls.onCommand(state), true);
  });
  const said = () => anonymous(replies.at(-1));
  const threadEvent = (name: string) => ({ event: "thread_runtime_updated", field: name });
  const channelEvents = (name: string, changes: Json) => [metaChanged("googlechat_settings", changes), { event: "channel_runtime_updated", field: name }];

  // The session.
  assert.deepEqual(await typed("/settings license work, spare"), { notice: "", channel: { engine: "codex" }, thread: { engine: "<work>", license_pool: '["<spare>"]' }, events: [sessionChanged("googlechat_settings", ["harness", "", "codex"], ["license", [], ["<work>", "<spare>"]]), threadEvent("license")] });
  assert.equal(said(), "Current session license updated. Applies to the next turn.");
  assert.deepEqual(await typed("/settings thread model gpt-6.2-sol"), { notice: "", channel: { engine: "codex" }, thread: { engine: "<work>", license_pool: '["<spare>"]', model: "gpt-6.2-sol" }, events: [sessionChanged("googlechat_settings", ["model", "", "gpt-6.2-sol"]), threadEvent("model")] });
  assert.deepEqual(await typed("/settings effort HIGH"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "<work>", license_pool: '["<spare>"]', model: "gpt-6.2-sol" }, events: [sessionChanged("googlechat_settings", ["effort", "", "high"]), threadEvent("effort")] });
  assert.deepEqual(await typed("/settings license any"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "codex", license_pool: "any", model: "gpt-6.2-sol" }, events: [sessionChanged("googlechat_settings", ["license", ["<work>", "<spare>"], ["any"]]), threadEvent("license")] });
  assert.deepEqual(await typed("/settings license nope"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "codex", license_pool: "any", model: "gpt-6.2-sol" }, events: [] });
  assert.equal(said(), "No license here is called “nope”. Codex licenses here: 1) Default sign-in (codex); 2) Work (<work>); 3) Spare (<spare>).");
  assert.deepEqual(await typed("/settings harness claude"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "claude" }, events: [sessionChanged("googlechat_settings", ["harness", "codex", "claude"], ["license", ["any"], ["claude"]], ["model", "gpt-6.2-sol", ""]), threadEvent("engine")] });
  assert.deepEqual(await typed("/settings license any"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "claude" }, events: [] });
  assert.equal(said(), "Claude Code has a single license here, so there is nothing to choose.");
  assert.deepEqual(await typed("/settings license default"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high" }, events: [sessionChanged("googlechat_settings", ["harness", "claude", ""], ["license", ["claude"], []]), threadEvent("license")] });
  // A bare harness takes the licenses the level above runs it on, and nothing more.
  assert.deepEqual(await typed("/settings harness codex"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "codex" }, events: [sessionChanged("googlechat_settings", ["harness", "", "codex"], ["license", [], ["codex"]]), threadEvent("engine")] });
  assert.deepEqual(await typed("/settings harness default"), { notice: "", channel: { engine: "codex" }, thread: { effort: "high" }, events: [sessionChanged("googlechat_settings", ["harness", "codex", ""], ["license", ["codex"], []]), threadEvent("engine")] });

  // The conversation.
  assert.deepEqual(await typed("/settings channel license spare, work"), { notice: "", channel: { engine: "<spare>", licensePool: ["<work>"], model: "", effort: "" }, thread: { effort: "high" },
    events: channelEvents("license", { engine: { from: "codex", to: "<spare>" }, licensePool: { from: null, to: ["<work>"] }, model: { from: null, to: "" }, effort: { from: null, to: "" } }) });
  assert.equal(said(), "Channel default license updated. Applies to the next turn.");
  assert.deepEqual(await typed("/settings channel model gpt-6-sol"), { notice: "", channel: { engine: "<spare>", licensePool: ["<work>"], model: "gpt-6-sol", effort: "" }, thread: { effort: "high" },
    events: channelEvents("model", { model: { from: "", to: "gpt-6-sol" } }) });
  assert.deepEqual(await typed("/settings channel effort ultra"), { notice: "", channel: { engine: "<spare>", licensePool: ["<work>"], model: "gpt-6-sol", effort: "ultra" }, thread: { effort: "high" },
    events: channelEvents("effort", { effort: { from: "", to: "ultra" } }) });
  assert.deepEqual(await typed("/settings channel harness claude"), { notice: "", channel: { engine: "claude", licensePool: "", model: "", effort: "" }, thread: { effort: "high" },
    events: channelEvents("engine", { engine: { from: "<spare>", to: "claude" }, licensePool: { from: ["<work>"], to: null }, model: { from: "gpt-6-sol", to: "" }, effort: { from: "ultra", to: "" } }) });
  // A harness the conversation left: its own license, with no licenses beside it.
  assert.deepEqual(await typed("/settings channel harness codex"), { notice: "", channel: { engine: "codex", licensePool: "", model: "", effort: "" }, thread: { effort: "high" },
    events: channelEvents("engine", { engine: { from: "claude", to: "codex" } }) });
  assert.deepEqual(await typed("/settings channel license any"), { notice: "", channel: { engine: "codex", licensePool: "any", model: "", effort: "" }, thread: { effort: "high" },
    events: channelEvents("license", { licensePool: { from: null, to: "any" } }) });
  // The session's bare harness now takes the conversation's "any license".
  assert.deepEqual(await typed("/settings harness codex"), { notice: "", channel: { engine: "codex", licensePool: "any", model: "", effort: "" }, thread: { effort: "high", engine: "codex", license_pool: "any" }, events: [sessionChanged("googlechat_settings", ["harness", "", "codex"], ["license", [], ["any"]]), threadEvent("engine")] });
  assert.deepEqual(await typed("/settings channel license default"), { notice: "", channel: { engine: "", licensePool: "", model: "", effort: "" }, thread: { effort: "high", engine: "codex", license_pool: "any" },
    events: channelEvents("license", { engine: { from: "codex", to: "" }, licensePool: { from: "any", to: null } }) });
  reset();
});

// ── Reset ─────────────────────────────────────────────────────────────────────────────────────

test("settings.thread.reset drops the session's harness, licenses, model and effort after a confirmation", async () => {
  const { work, spare } = severalLicenses();
  const f = await conversation("msteams", { engine: "codex" }), door = teamsDoor(f);
  setThreadRuntimeOverrides(f.slug, SESSION, { engine: work.id, licensePool: [spare.id], model: "gpt-6-sol", effort: "high" });
  await door.show();
  // The first click only asks.
  const asked = await f.record(async () => { await door.act("settings.thread.reset"); });
  assert.deepEqual(asked, { notice: "", channel: { engine: "codex" }, thread: { effort: "high", engine: "<work>", license_pool: '["<spare>"]', model: "gpt-6-sol" }, events: [] });
  assert.deepEqual(await f.record(() => door.act("settings.confirm", { token: f.state.confirmation.token })), {
    notice: "Session overrides cleared. Its model and effort follow channel defaults; an existing session retains its engine until you explicitly switch it.",
    channel: { engine: "codex" }, thread: {}, events: [sessionChanged("teams_settings", ["harness", "codex", ""], ["license", ["<work>", "<spare>"], []], ["model", "gpt-6-sol", ""], ["effort", "high", ""])],
  });
  // Nothing to clear: the same answer, nothing logged.
  assert.deepEqual(await f.record(() => handleGeneral("settings.thread.reset", {}, door.context())), {
    notice: "Session overrides cleared. Its model and effort follow channel defaults; an existing session retains its engine until you explicitly switch it.",
    channel: { engine: "codex" }, thread: {}, events: [],
  });
  reset();
});

// ── The two stale refusals ────────────────────────────────────────────────────────────────────

test("the card's baseline: a conversation or a session changed after the card showed it is refused, field by field", async () => {
  const { work, spare } = severalLicenses();
  const apply = { scope: "channel", channel_engine: "codex", channel_license: work.id, channel_also: "", channel_model: "gpt-6-sol", channel_effort: "high" };
  for (const moved of [{ engine: spare.id }, { model: "gpt-6.2-sol" }, { effort: "low" }, { licensePool: [spare.id] }]) {
    const f = await conversation("googlechat", { engine: work.id }), door = chatDoor(f);
    await door.show();
    await patchChannelMeta(f.slug, moved);
    const after = runtimeOf(await getChannelMeta(f.slug));
    assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", apply)), { error: BASELINE_STALE, notice: "", channel: anonymous(after), thread: {}, events: [] }, JSON.stringify(Object.keys(moved)));
  }
  const threadApply = { scope: "thread", thread_engine: "codex", thread_license: work.id, thread_also: "", thread_model: "gpt-6-sol", thread_effort: "high" };
  for (const moved of [{ engine: spare.id }, { model: "gpt-6.2-sol" }, { effort: "low" }, { engine: work.id, licensePool: [spare.id] }]) {
    const f = await conversation("googlechat", { engine: "codex" }), door = chatDoor(f);
    setThreadRuntimeOverrides(f.slug, SESSION, { engine: work.id });
    await door.show();
    setThreadRuntimeOverrides(f.slug, SESSION, { engine: work.id, ...moved });
    const after = rows(f.slug);
    assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", threadApply)), { error: BASELINE_STALE, notice: "", channel: { engine: "codex" }, thread: anonymous(after), events: [] }, JSON.stringify(Object.keys(moved)));
  }
  // The locked flag is part of the baseline too.
  for (const scope of ["channel", "thread"]) {
    const f = await conversation("googlechat", { engine: "codex" }), door = chatDoor(f);
    await door.show();
    f.state.runtimeBaseline[scope].locked = true;
    const data = scope === "channel" ? apply : threadApply;
    assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", data)), { error: BASELINE_STALE, notice: "", channel: { engine: "codex" }, thread: {}, events: [] }, scope);
  }
  // In the Teams window the same refusal is a notice on the repainted card.
  const f = await conversation("msteams", { engine: "claude" }), door = teamsDoor(f);
  await door.show();
  await patchChannelMeta(f.slug, { model: "opus" });
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6-sol", channel_effort: "high", ...door.access() })), {
    notice: `Not saved: ${BASELINE_STALE} Nothing was written.`, channel: { engine: "claude", model: "opus" }, thread: {}, events: [] });
  reset();
});

test("the store's own check: a session changed between the door's fresh read and its write is refused in the store's words", async () => {
  reset();
  const f = await conversation("msteams", { engine: "claude" }), door = teamsDoor(f, { batch: false });
  const ctx = door.context();
  await ctx.authorize();
  await door.show();
  // The rows are read between the door's first and second roster check; this lands after them.
  f.onAuthorize = (call) => { if (call === 2) setThreadRuntimeOverrides(f.slug, SESSION, { model: "sonnet" }); };
  assert.deepEqual(await f.record(() => handleGeneral("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "gpt-6-sol", thread_effort: "high" }, ctx)), {
    error: STORE_STALE, notice: "", channel: { engine: "claude" }, thread: { model: "sonnet" }, events: [] });
});

// ── The Google Chat model dialog ──────────────────────────────────────────────────────────────

test("the Google Chat model dialog: apply to the thread, apply to the conversation, and reset", async () => {
  reset();
  const f = await conversation("googlechat", { engine: "claude" });
  const view = createGoogleChatModelDialog({ connector, authorize: f.authorize, runtimeScopes: generalRuntimeScopes as never, handleGeneral: handleGeneral as never });
  const state = { ...f.state, dialog: true } as any;
  const words = (card: Json) => JSON.stringify(card);
  const pick = async (harness: string, model: string, effort: string) => {
    await view.open(state, "dialog");
    await view.handle("model.harness", { harness }, state, "dialog");
    await view.handle("model.pick", { model }, state, "dialog");
    await view.handle("model.effort", { effort }, state, "dialog");
  };
  await pick("codex", "gpt-6-sol", "high");
  let card: Json = {};
  assert.deepEqual(await f.record(async () => { card = await view.handle("model.apply", { scope: "thread" }, state, "dialog"); }), {
    notice: "", channel: { engine: "claude" }, thread: { effort: "high", engine: "codex", model: "gpt-6-sol" },
    events: [sessionChanged("googlechat_settings_dialog", ["harness", "", "codex"], ["license", [], ["codex"]], ["model", "", "gpt-6-sol"], ["effort", "", "high"]), { event: "thread_runtime_updated", fields: ["engine", "model", "effort", "licensePool"] }],
  });
  assert.match(words(card), /Thread overrides updated\. Applies to the next turn\./);
  await pick("codex", "gpt-6.2-sol", "");
  assert.deepEqual(await f.record(async () => { card = await view.handle("model.apply", { scope: "channel" }, state, "dialog"); }), {
    notice: "", channel: { engine: "codex", licensePool: "", model: "gpt-6.2-sol", effort: "" }, thread: { effort: "high", engine: "codex", model: "gpt-6-sol" },
    events: [
      metaChanged("googlechat_settings_dialog", { engine: { from: "claude", to: "codex" }, model: { from: null, to: "gpt-6.2-sol" }, effort: { from: null, to: "" } }),
      { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool"] },
    ],
  });
  assert.match(words(card), /Channel defaults updated\. Applies to the next turn\./);
  await view.open(state, "dialog");
  assert.deepEqual(await f.record(async () => { card = await view.handle("model.reset", {}, state, "dialog"); }), {
    notice: "", channel: { engine: "codex", licensePool: "", model: "gpt-6.2-sol", effort: "" }, thread: {}, events: [sessionChanged("googlechat_settings_dialog", ["harness", "codex", ""], ["license", ["codex"], []], ["model", "gpt-6-sol", ""], ["effort", "high", ""])],
  });
  assert.match(words(card), /Session overrides cleared\./);
});

// ── The Teams /model card ─────────────────────────────────────────────────────────────────────

test("the Teams /model card: a save, and the repaint that says nothing was saved when the license changed", async () => {
  const { work, spare } = severalLicenses();
  // "Narrow" serves one model only, so a choice made from another license's list cannot run on it.
  const slug = `runtime-doors-model-card-${++sequence}`, sent: Json[] = [];
  const message = { ...(makeInbound as (input: Json) => Json)({ platform: "msteams", kind: "group", conversationId: `19:${slug}`, messageId: "root", userId: "29:model-owner", text: "/model", mentionsBot: true }) };
  const meta = { engine: "claude", model: "sonnet" };
  const cardConnector = { platform: "msteams", api: { sendActivity: async () => assert.fail("the picker sends no file consent") }, postCard: async (payload: Json) => { sent.push(payload); return { messageId: `card-${sent.length}` }; }, updateCard: async (payload: Json) => { sent.push(payload); } };
  const native = (createTeamsControls as (options: Json) => Json)({ connector: cardConnector, authorize: async () => ({ meta, userIsAdmin: true }) });
  const args = { message, sessionKey: SESSION, entry: { slug }, meta, authorIsAdmin: true, reply: async () => {}, controls: createConversationControls() };
  const shown = () => sent.at(-1)!.card as Json;
  const submit = async (verb: string, data: Json = {}) => {
    const action = [...shown().actions, ...shown().body.filter((item: Json) => item.type === "ActionSet").flatMap((item: Json) => item.actions)].find((item: Json) => item.verb === verb);
    assert.ok(action, `the card offers ${verb}`);
    return native.onInvoke({ type: "invoke", name: "adaptiveCard/action", serviceUrl: "https://smba.trafficmanager.net/teams/", from: { id: message.userId },
      conversation: { id: message.rawConversationId }, value: { action: { type: "Action.Execute", verb, data: { ...action.data, ...data } } } });
  };
  const texts = () => anonymous(shown().body.filter((item: Json) => item.type === "TextBlock").map((item: Json) => item.text));
  const eventNames = (mark: number) => db().prepare("SELECT event FROM events WHERE id > ? AND slug = ? ORDER BY id").all(mark, slug).map((row) => row.event).filter((name) => RUNTIME_EVENTS.includes(name));

  assert.equal(await native.onCommand(args), true);
  await submit("model.load", { engine: "codex" });
  // An effort no model of the loaded license has, sent beside another license: that license's
  // lists are loaded and nothing is saved.
  await submit("model.save", { engine: "codex", license: work.id, also: "", model: "default", effort: "bogus" });
  assert.equal(texts()[2], "License changed, so its models were loaded and nothing was saved. Choose a model and effort, then Apply.");
  assert.deepEqual(rows(slug), {});

  const mark = lastEvent();
  await submit("model.save", { engine: "codex", license: work.id, also: spare.id, model: "gpt-6-sol", effort: "high" });
  assert.deepEqual(texts(), ["Session settings", "Session harness: Codex · Work, then Spare; model: gpt-6-sol.", "Session effort: high."]);
  assert.deepEqual(anonymous(rows(slug)), { effort: "high", engine: "<work>", license_pool: '["<spare>"]', model: "gpt-6-sol" });
  // The card saves by replaying /model and /effort, which were behind the settings layer already.
  assert.deepEqual(eventNames(mark), ["thread_setting_changed", "thread_setting_changed"]);
  reset();
});

// ── Several licenses of one harness ───────────────────────────────────────────────────────────

test("the license step: a pick, a selection kept as stored, and a harness without a step", async () => {
  const { work, spare } = severalLicenses();
  const f = await conversation("msteams", { engine: "claude" }), door = teamsDoor(f);
  const apply = async (data: Json) => { await door.show(); return f.record(() => door.act("settings.runtime.apply", { ...data, ...door.access() })); };
  const saved = (scope: "channel" | "thread") => ({ event: `${scope}_runtime_updated`, fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" });

  // Harness changed on a card that showed no license step for it: the conversation's own
  // selection for that harness, else the harness's own license with nothing beside it.
  assert.deepEqual(await apply({ scope: "thread", thread_engine: "codex", thread_model: "__default__", thread_effort: "__default__" }),
    { notice: "Thread overrides saved. Applies to the next turn.", channel: { engine: "claude" }, thread: { engine: "codex" }, events: [sessionChanged("teams_settings", ["harness", "", "codex"], ["license", [], ["codex"]]), saved("thread")] });
  // The license step, as Teams submits it.
  assert.deepEqual(await apply({ scope: "channel", channel_engine: "codex", channel_license: work.id, channel_also: `${spare.id},codex`, channel_model: "gpt-6-sol", channel_effort: "__default__" }), {
    notice: "Channel defaults saved. Applies to the next turn.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6-sol", effort: "" }, thread: { engine: "codex" },
    events: [metaChanged("teams_settings", { engine: { from: "claude", to: "<work>" }, licensePool: { from: null, to: ["codex", "<spare>"] }, model: { from: null, to: "gpt-6-sol" }, effort: { from: null, to: "" } }), saved("channel")],
  });
  // A model change on a card whose license step is unchanged keeps the selection as stored.
  assert.deepEqual(await apply({ scope: "channel", channel_engine: "codex", channel_license: work.id, channel_also: `${spare.id},codex`, channel_model: "gpt-6.2-sol", channel_effort: "__default__" }), {
    notice: "Channel defaults saved. Applies to the next turn.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6.2-sol", effort: "" }, thread: { engine: "codex" },
    events: [metaChanged("teams_settings", { model: { from: "gpt-6-sol", to: "gpt-6.2-sol" } }), saved("channel")],
  });
  // "Any license" for the session, then one license with another to move to.
  assert.deepEqual(await apply({ scope: "thread", thread_engine: "codex", thread_license: "any", thread_also: "", thread_model: "__default__", thread_effort: "high" }),
    { notice: "Thread overrides saved. Applies to the next turn.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6.2-sol", effort: "" }, thread: { effort: "high", engine: "codex", license_pool: "any" }, events: [sessionChanged("teams_settings", ["license", ["codex"], ["any"]], ["effort", "", "high"]), saved("thread")] });
  assert.deepEqual(await apply({ scope: "thread", thread_engine: "codex", thread_license: spare.id, thread_also: work.id, thread_model: "__default__", thread_effort: "high" }),
    { notice: "Thread overrides saved. Applies to the next turn.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6.2-sol", effort: "" }, thread: { effort: "high", engine: "<spare>", license_pool: '["<work>"]' }, events: [sessionChanged("teams_settings", ["license", ["any"], ["<spare>", "<work>"]]), saved("thread")] });
  // A license the conversation may not use is refused in the license pool's words.
  assert.deepEqual(await apply({ scope: "thread", thread_engine: "codex", thread_license: "codex-lic-00000000", thread_also: "", thread_model: "__default__", thread_effort: "high" }),
    { notice: "Not saved: That Codex license is not available in this conversation. Nothing was written.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6.2-sol", effort: "" }, thread: { effort: "high", engine: "<spare>", license_pool: '["<work>"]' }, events: [] });
  // A session that follows a conversation on several licenses, pinned by a bare harness.
  setThreadRuntimeOverrides(f.slug, SESSION, {});
  await saveSession(f.slug, SESSION, "live-session", "claude");
  const chat = teamsDoor(f, { batch: false });
  assert.deepEqual(await f.record(() => chat.act("settings.runtime", { scope: "thread", field: "engine", thread_engine: "codex" })),
    { notice: "Current session engine updated. Applies to the next turn.", channel: { engine: "<work>", licensePool: ["<spare>", "codex"], model: "gpt-6.2-sol", effort: "" }, thread: { engine: "<work>", license_pool: '["<spare>","codex"]' }, events: [sessionChanged("teams_settings", ["harness", "", "codex"], ["license", [], ["<work>", "<spare>", "codex"]]), { event: "thread_runtime_updated", field: "engine" }] });
  reset();
});

// ── A harness named with no license step ──────────────────────────────────────────────────────

test("a harness named with no license step takes the selection of the level above as that level stores it", async () => {
  const single = (f: Fixture, scope: string) => f.record(() => teamsDoor(f, { batch: false }).act("settings.runtime", { scope, field: "engine", [`${scope}_engine`]: "codex" }));
  const batch = async (f: Fixture, scope: string) => { const door = teamsDoor(f); await door.show(); return f.record(() => door.act("settings.runtime.apply", { scope, [`${scope}_engine`]: "codex", [`${scope}_model`]: "__default__", [`${scope}_effort`]: "__default__", ...door.access() })); };
  const stored = (recorded: Recorded) => ({ channel: recorded.channel, thread: recorded.thread, ...(recorded.error ? { error: recorded.error } : {}) });

  // The gateway runs on a license an administrator added, then on any other license of that
  // harness. A conversation on the other harness is given the harness by name: it starts on the
  // gateway's license, never on the harness's own sign-in.
  reset();
  const spare = signedInLicense("Spare");
  named = [[spare.id, "<spare>"]];
  saveSettings({ engine: spare.id, enginePool: "any" });
  const taken = { engine: "<spare>", licensePool: "any", model: "", effort: "" };
  assert.deepEqual(stored(await single(await conversation("msteams", { engine: "claude" }), "channel")), { channel: taken, thread: {} });
  assert.deepEqual(stored(await batch(await conversation("msteams", { engine: "claude" }), "channel")), { channel: taken, thread: {} });
  const dialogue = await conversation("googlechat", { engine: "claude" });
  const view = createGoogleChatModelDialog({ connector, authorize: dialogue.authorize, runtimeScopes: generalRuntimeScopes as never, handleGeneral: handleGeneral as never });
  const state = { ...dialogue.state, dialog: true } as any;
  await view.open(state, "dialog");
  await view.handle("model.harness", { harness: "codex" }, state, "dialog");
  await view.handle("model.pick", { model: "gpt-6-sol" }, state, "dialog");
  await view.handle("model.effort", { effort: "" }, state, "dialog");
  assert.deepEqual(stored(await dialogue.record(async () => { await view.handle("model.apply", { scope: "channel" }, state, "dialog"); })), { channel: { ...taken, model: "gpt-6-sol" }, thread: {} });
  // A session of a conversation on the other harness: the level above it is that conversation,
  // which has no selection for the harness, so the harness's own license and nothing beside it.
  const session = await conversation("msteams", { engine: "claude" });
  assert.deepEqual(stored(await single(session, "thread")), { channel: { engine: "claude" }, thread: { engine: "codex" } });
  assert.deepEqual(stored(await batch(await conversation("msteams", { engine: "claude" }), "thread")), { channel: { engine: "claude" }, thread: { engine: "codex" } });

  // The level above a direct message is its template: the template's license first, then any.
  reset();
  const work = signedInLicense("Work");
  named = [[work.id, "<work>"]];
  saveSettings({ dmTemplates: { user: { engine: work.id, licensePool: "any" } } });
  for (const engine of ["", "claude"]) {
    const dm = await conversation("msteams", { isDM: true, template: "user", engine });
    assert.deepEqual(stored(await single(dm, "channel")), { channel: { engine: "<work>", licensePool: "any", model: "", effort: "" }, thread: {} }, `own default ${JSON.stringify(engine)}`);
  }
  saveSettings({ dmTemplates: {} });

  // "Any license" beside the harness's own license stays "any" where that license is the only
  // one today: a license added later is used without anybody choosing again.
  reset({ engine: "codex", enginePool: "any" });
  named = [];
  const any = { engine: "codex", licensePool: "any", model: "", effort: "" };
  assert.deepEqual(stored(await single(await conversation("msteams", { engine: "claude" }), "channel")), { channel: any, thread: {} });
  assert.deepEqual(stored(await batch(await conversation("msteams", { engine: "claude" }), "channel")), { channel: any, thread: {} });
  assert.deepEqual(stored(await single(await conversation("msteams", { engine: "" }), "thread")), { channel: { engine: "" }, thread: { engine: "codex", license_pool: "any" } });
  reset();
});

test("a selection the card did not change is written back as stored: a removed license in its list stays, and so does the session's recorded license move", async () => {
  reset();
  const REMOVED = "codex-lic-deadbeef";
  const moveOf = (slug: string) => db().prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = 'selection_move'").all(slug, SESSION).map((row) => row.value);
  for (const how of ["batch", "single"]) {
    const f = await conversation("msteams", { engine: "claude" });
    setThreadRuntimeOverrides(f.slug, SESSION, { engine: "codex", licensePool: [REMOVED] });
    db().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, 'selection_move', ?)").run(f.slug, SESSION, "moved");
    const door = teamsDoor(f, { batch: how === "batch" });
    await door.show();
    const recorded = await f.record(() => (how === "batch"
      ? door.act("settings.runtime.apply", { scope: "thread", thread_engine: "codex", thread_model: "gpt-6.2-sol", thread_effort: "__default__", ...door.access() })
      : door.act("settings.runtime", { scope: "thread", field: "model", thread_model: "gpt-6.2-sol" })));
    assert.deepEqual([recorded.error, recorded.thread, moveOf(f.slug)], [undefined, { engine: "codex", license_pool: `["${REMOVED}"]`, model: "gpt-6.2-sol", selection_move: "moved" }, ["moved"]], how);
    assert.deepEqual(recorded.events, [sessionChanged("teams_settings", ["model", "", "gpt-6.2-sol"]),
      how === "batch" ? { event: "thread_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" } : { event: "thread_runtime_updated", field: "model" }], how);
  }
  // A conversation's default that names a license which was removed afterwards: the record's own
  // write keeps no license that is not one, so the list is stored without it, as it always was.
  const gone = signedInLicense("Gone");
  named = [[gone.id, "<gone>"]];
  const f = await conversation("msteams", { engine: "codex", licensePool: [gone.id] }), door = teamsDoor(f);
  reset();
  assert.deepEqual(anonymous(runtimeOf(await getChannelMeta(f.slug))), { engine: "codex", licensePool: ["<gone>"] });
  await door.show();
  assert.deepEqual(await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "gpt-6.2-sol", channel_effort: "__default__", ...door.access() })), {
    notice: "Channel defaults saved. Applies to the next turn.", channel: { engine: "codex", licensePool: "", model: "gpt-6.2-sol", effort: "" }, thread: {},
    events: [metaChanged("teams_settings", { licensePool: { from: ["<gone>"], to: null }, model: { from: null, to: "gpt-6.2-sol" }, effort: { from: null, to: "" } }), { event: "channel_runtime_updated", fields: ["engine", "model", "effort", "licensePool"], via: "teams_settings" }],
  });
});

test("an effort a card action carries in capitals is stored as it was sent", async () => {
  reset();
  const f = await conversation("msteams", { engine: "codex" }), door = teamsDoor(f);
  await door.show();
  assert.deepEqual((await f.record(() => door.act("settings.runtime.apply", { scope: "thread", thread_engine: "__default__", thread_model: "__default__", thread_effort: "HIGH", ...door.access() }))).thread, { effort: "HIGH" });
  await door.show();
  assert.deepEqual((await f.record(() => door.act("settings.runtime.apply", { scope: "channel", channel_engine: "codex", channel_model: "__default__", channel_effort: "HIGH", ...door.access() }))).channel, { engine: "codex", licensePool: "", model: "", effort: "HIGH" });
  const one = teamsDoor(f, { batch: false });
  assert.deepEqual((await f.record(() => one.act("settings.runtime", { scope: "thread", field: "effort", thread_effort: "MAX" }))).thread, { effort: "MAX" });
});
