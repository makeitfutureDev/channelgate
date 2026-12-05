// Slack's runtime doors behind the settings layer (src/slack/runtime-door.ts), and the two pins
// every chat system makes the same way (the harness-switch card, the `claude` / `codex`
// directive): what the layer adds to them. The doors' unchanged behaviour is recorded step by
// step in slack-runtime-doors-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { saveSettings } = await import("../src/config/settings.js");
const store: any = await import("../src/config/store.js");
const pins: any = await import("../src/gateway/thread-engine.js");
const { effectiveMeta } = await import("../src/gateway/effective-meta.js");
const slackApp: any = await import("../src/slack/app.js");
const wizard: any = await import("../src/slack/model-wizard.js");
const { slackRuntimeDoor, storeSlackRuntime } = await import("../src/slack/runtime-door.ts");
const { selectionChanges } = await import("../src/gateway/runtime-pick.ts");
const { RUNTIME_HARNESS, RUNTIME_LICENSE } = await import("../src/gateway/settings/runtime.ts");
const { applyEngineDirective }: any = await import("../src/gateway/engine-directive.ts");
const { pinHarnessChoice }: any = await import("../src/platforms/harness-switch-choice.ts");

const ADMIN = "U_RD_ADMIN", MEMBER = "U_RD_MEMBER";
const db: any = getDb();
const mark = () => Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
const auditSince = (from: number, event = "thread_setting_changed") => db.prepare("SELECT channel, author, slug, data FROM events WHERE id > ? AND event = ? ORDER BY id").all(from, event)
  .map((row: any) => ({ channel: row.channel, author: row.author, slug: row.slug, ...JSON.parse(row.data || "{}") }));
const pinOf = async (slug: string, thread: string) => [await pins.getThreadEngine(slug, thread), await pins.getThreadModel(slug, thread), await pins.getThreadEffort(slug, thread)];

async function conversation(id: string, name: string, meta: Record<string, unknown> = {}) {
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
  const entry = await store.upsertChannelEntry(id, { name, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "channel", isDM: false, template: "custom", engine: "claude", model: "", effort: "", allowNetwork: false, ...meta });
  return entry as { slug: string; name: string };
}
// The Slack client the Settings page asks who is in the conversation.
const slackWith = (members: string[]) => ({ conversations: { members: async () => ({ members, response_metadata: {} }) } });
// The Settings handler's own check of the clicker, as it hands it to the layer.
const admitClicker = (client: unknown, channelId: string, slug: string, userId: string) => async () => {
  await slackApp.channelSettingsContext(client, { channelId, userId, expectedSlug: slug, verifyMembership: true });
};

test("a resolved selection is handed to the layer as the harness and license changes that store exactly it", () => {
  assert.deepEqual(selectionChanges({ engine: "" }), [{ key: RUNTIME_HARNESS, value: "" }]);
  assert.deepEqual(selectionChanges({ engine: "codex", licensePool: "any" }), [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["any"] }]);
  assert.deepEqual(selectionChanges({ engine: "codex", licensePool: "" }), [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["codex"] }]);
  assert.deepEqual(selectionChanges({ engine: "claude", licensePool: ["claude-lic-0a1b2c3d"] }), [{ key: RUNTIME_HARNESS, value: "claude" }, { key: RUNTIME_LICENSE, value: ["claude", "claude-lic-0a1b2c3d"] }]);
  // A license named with nothing beside it goes where the harness goes: exactly that license.
  assert.deepEqual(selectionChanges({ engine: "codex-lic-0a1b2c3d" }), [{ key: RUNTIME_HARNESS, value: "codex-lic-0a1b2c3d" }]);
});

test("someone whose access ended after the Settings page opened is refused at the write, and nothing is stored or audited", async () => {
  const thread = "1910000000.000100";
  const entry = await conversation("C_RD_GONE", "rd-gone", { model: "sonnet", effort: "medium" });
  const meta = await store.getChannelMeta(entry.slug);
  const state = { channelId: "C_RD_GONE", slug: entry.slug, threadTs: thread, ownerId: MEMBER };
  await pins.setThreadEngine(entry.slug, thread, "claude");
  await pins.setThreadModel(entry.slug, thread, "haiku");
  const before = await pinOf(entry.slug, thread);

  // Opened as a member; by the click they have left the channel.
  const left = admitClicker(slackWith([ADMIN]), "C_RD_GONE", entry.slug, MEMBER);
  const from = mark();
  await assert.rejects(slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "codex", admission: left }), /no longer a member of this channel/);
  await assert.rejects(slackApp.clearThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, admission: left }), /no longer a member of this channel/);
  await assert.rejects(slackApp.applyChannelRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "codex", admission: left }), /no longer a member of this channel/);
  assert.deepEqual(await pinOf(entry.slug, thread), before);
  assert.equal((await store.getChannelMeta(entry.slug)).engine, "claude");

  // Still a member, but no longer approved to talk here at all.
  await store.setUser(MEMBER, { name: "Member", approved: false, isAdmin: false });
  const present = admitClicker(slackWith([ADMIN, MEMBER]), "C_RD_GONE", entry.slug, MEMBER);
  await assert.rejects(slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "model", value: "sonnet", admission: present }), /not authorized/i);
  await assert.rejects(slackApp.applyChannelRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "effort", value: "high", admission: present }), /not authorized/i);
  assert.deepEqual(await pinOf(entry.slug, thread), before);
  assert.equal((await store.getChannelMeta(entry.slug)).effort, "medium");
  assert.deepEqual(auditSince(from), []);
  assert.deepEqual(auditSince(from, "channel_meta_changed"), []);
  assert.deepEqual(auditSince(from, "thread_runtime_updated"), [], "the page's own row follows the write, so a refused write logs none");

  // The same person, admitted again, changes the thread through the same call.
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
  await slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "codex", admission: present });
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "codex");
});

test("the wizard's door asks again at the write: a card painted for someone who has since lost access stores nothing", async () => {
  const thread = "1910000000.000200";
  const entry = await conversation("C_RD_WIZ", "rd-wiz");
  const meta = await store.getChannelMeta(entry.slug);
  const ephemerals: string[] = [];
  const client = { chat: { update: async () => ({ ok: true }), postEphemeral: async ({ text }: any) => { ephemerals.push(text); return { ok: true }; }, postMessage: async () => ({ ok: true }) } };
  const click = () => wizard.handleModelWizard({
    ack: async () => {}, body: { user: { id: MEMBER }, channel: { id: "C_RD_WIZ" }, container: { channel_id: "C_RD_WIZ", message_ts: "1910000000.000201" } },
    action: { action_id: "cg_mw_engine_codex", value: JSON.stringify({ s: "t", t: thread }) }, client, respond: async () => {},
  });
  await store.setUser(MEMBER, { name: "Member", approved: false, isAdmin: false });
  const from = mark();
  await click();
  assert.deepEqual(ephemerals, ["You're not approved to change runtime settings here."]);
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "");
  // The door itself, for a pick that got past the handler's first look: the layer runs the
  // door's admission before it stores, and says the door's own words.
  const door = slackRuntimeDoor("wizard", { actor: MEMBER, admission: async () => { throw new Error("You're not approved to change runtime settings here."); } });
  await assert.rejects(storeSlackRuntime(door, { scope: "thread", channelId: "C_RD_WIZ", slug: entry.slug, threadKey: thread, meta }, { selection: { engine: "codex", licensePool: "" } }),
    (error: any) => error.code === "setting_refused" && error.refusal.code === "authority" && error.message === "You're not approved to change runtime settings here.");
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "");
  assert.deepEqual(auditSince(from), []);
});

test("a pick the approved-harness lock no longer admits is refused at the write with the lock's own message", async () => {
  const thread = "1910000000.000300";
  const entry = await conversation("C_RD_LOCK", "rd-lock");
  // The page was painted while Codex was still approved here …
  const painted = await store.getChannelMeta(entry.slug);
  const state = { channelId: "C_RD_LOCK", slug: entry.slug, threadTs: thread, ownerId: ADMIN };
  // … and an administrator narrowed the conversation to Claude before the click landed.
  await store.saveChannelMeta(entry.slug, { ...painted, approvedEngines: ["claude"] });
  const lock = /Codex is not approved for this conversation\. Approved here: Claude\./;
  const from = mark();
  await assert.rejects(slackApp.applyThreadRuntimeSelection({ entry, meta: painted, state, actorId: ADMIN, field: "engine", value: "codex" }), lock);
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "");
  await assert.rejects(pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: "codex", meta: effectiveMeta(painted), actor: MEMBER, channelId: "C_RD_LOCK" }), lock);
  await assert.rejects(applyEngineDirective({ text: "codex: go", slug: entry.slug, threadKey: thread, meta: effectiveMeta(painted), actor: MEMBER, channelId: "C_RD_LOCK", validate: async () => true }), lock);
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "");
  assert.deepEqual(auditSince(from), []);
  // A click that reads the record as it is now is refused by the door's own check, same words.
  const current = await store.getChannelMeta(entry.slug);
  await assert.rejects(slackApp.applyThreadRuntimeSelection({ entry, meta: current, state, actorId: ADMIN, field: "engine", value: "codex" }), lock);
  await assert.rejects(slackApp.applyChannelRuntimeSelection({ entry, meta: current, state, actorId: ADMIN, field: "engine", value: "codex" }), lock);
});

test("the directive and the switch-card pin each write one audit row naming the person, and none when nothing moves", async () => {
  const thread = "1910000000.000400";
  const entry = await conversation("C_RD_AUDIT", "rd-audit");
  const meta = effectiveMeta(await store.getChannelMeta(entry.slug));
  const at = { slug: entry.slug, threadKey: thread, meta, actor: MEMBER, channelId: "C_RD_AUDIT" };
  await pins.setThreadEngine(entry.slug, thread, "claude");
  await pins.setThreadModel(entry.slug, thread, "haiku");
  await pins.setThreadEffort(entry.slug, thread, "high");

  let from = mark();
  await pinHarnessChoice({ ...at, engine: "codex" });
  assert.deepEqual(auditSince(from), [{
    channel: "C_RD_AUDIT", author: MEMBER, slug: entry.slug, thread, door: "menu", source: "harness-switch-card",
    changed: [
      { key: "runtime.harness", from: "claude", to: "codex" },
      { key: "runtime.license", from: ["claude"], to: ["codex"] },
      { key: "runtime.model", from: "haiku", to: "" },
    ],
  }]);
  assert.deepEqual(await pinOf(entry.slug, thread), ["codex", "", "high"], "an effort the harness knows stays");
  from = mark();
  await pinHarnessChoice({ ...at, engine: "codex" });
  assert.deepEqual(auditSince(from), [], "a pin that is already there is no change");

  from = mark();
  const result = await applyEngineDirective({ ...at, text: "claude: summarize this", validate: async () => true });
  assert.deepEqual(result, { refused: false, engine: "claude", licensePool: "", text: "summarize this", switched: true });
  assert.deepEqual(auditSince(from), [{
    channel: "C_RD_AUDIT", author: MEMBER, slug: entry.slug, thread, door: "command", source: "directive",
    changed: [{ key: "runtime.harness", from: "codex", to: "claude" }, { key: "runtime.license", from: ["codex"], to: ["claude"] }],
  }]);
  from = mark();
  assert.equal((await applyEngineDirective({ ...at, text: "claude again", validate: async () => true })).switched, false);
  assert.deepEqual(await applyEngineDirective({ ...at, text: "codex: no", validate: async () => false }), { refused: true });
  assert.equal((await applyEngineDirective({ ...at, text: "codex: retry", validate: async () => true, skipSelection: true })).switched, false);
  assert.deepEqual(auditSince(from), [], "a directive that changes nothing, a refused one and a card retry write no row");
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "claude");
});
