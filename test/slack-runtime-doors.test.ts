// Slack's runtime doors behind the settings layer (src/slack/runtime-door.ts), and the two pins
// every chat system makes the same way (the harness-switch card, the `claude` / `codex`
// directive): what the layer adds to them. The doors' unchanged behaviour is recorded step by
// step in slack-runtime-doors-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const { getDb } = await import("../src/db/index.js");
const { saveSettings, getEngineEnabledMap } = await import("../src/config/settings.js");
const { onConfigChange } = await import("../src/config/change-events.js");
const { createLicense }: any = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const store: any = await import("../src/config/store.js");
const pins: any = await import("../src/gateway/thread-engine.js");
const { effectiveMeta } = await import("../src/gateway/effective-meta.js");
const slackApp: any = await import("../src/slack/app.js");
const wizard: any = await import("../src/slack/model-wizard.js");
const { slackRuntimeDoor, storeSlackRuntime } = await import("../src/slack/runtime-door.ts");
// `/resume` is the registry's on every chat system; its door is the command's own.
const { resumeDoor } = await import("../src/gateway/session-commands.ts");
const { resolvedChanges } = await import("../src/gateway/runtime-pick.ts");
const { DoorResolved, RUNTIME_EFFORT, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { applyEngineDirective }: any = await import("../src/gateway/engine-directive.ts");
const { pinHarnessChoice }: any = await import("../src/platforms/harness-switch-choice.ts");

const ADMIN = "U_RD_ADMIN", MEMBER = "U_RD_MEMBER";
const db: any = getDb();
const mark = () => Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
const auditSince = (from: number, event = "thread_setting_changed") => db.prepare("SELECT channel, author, slug, data FROM events WHERE id > ? AND event = ? ORDER BY id").all(from, event)
  .map((row: any) => ({ channel: row.channel, author: row.author, slug: row.slug, ...JSON.parse(row.data || "{}") }));
const pinOf = async (slug: string, thread: string) => [await pins.getThreadEngine(slug, thread), await pins.getThreadModel(slug, thread), await pins.getThreadEffort(slug, thread)];
const poolOf = (slug: string, thread: string) => pins.getThreadLicensePool(slug, thread);
// One more Codex license beside the default sign-in, signed in. Call after conversation(): it resets the licenses.
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "rd" } })).toString("base64url")}.fixture`;
function license(label: string): string {
  const made: any = createLicense({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(made.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(made.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "rd" } }), { mode: 0o600 });
  return made.id;
}
const switchOff = (...ids: string[]) => saveSettings({ engineEnabled: { ...getEngineEnabledMap(), ...Object.fromEntries(ids.map((id) => [id, false])) } });
const admitted = async () => {};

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

test("what a door resolved is handed to the layer whole, as values only code can make", () => {
  const changes = resolvedChanges({ selection: { engine: "codex-lic-0a1b2c3d", licensePool: "any" }, model: "gpt-6.1-terra", effort: "" });
  assert.deepEqual(changes.map((change: any) => change.key), [RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]);
  assert.ok(changes.every((change: any) => change.value instanceof DoorResolved));
  // The selection is one value: its license is not split from "any" on the way.
  assert.deepEqual(changes.map((change: any) => change.value.value), [{ engine: "codex-lic-0a1b2c3d", licensePool: "any" }, "gpt-6.1-terra", ""]);
  // Only what the pick names is handed over; no license means no pool either.
  assert.deepEqual(resolvedChanges({}), []);
  assert.deepEqual(resolvedChanges({ model: "haiku" }).map((change: any) => change.key), [RUNTIME_MODEL]);
  assert.deepEqual((resolvedChanges({ selection: { engine: "", licensePool: "any" } })[0] as any).value.value, { engine: "", licensePool: "" });
});

test("Any license and a pool are stored as the door resolved them, not read again against what can run now", async () => {
  const thread = "1910000000.000050";
  const entry = await conversation("C_RD_ANY", "rd-any");
  const meta = await store.getChannelMeta(entry.slug);
  const at = { scope: "thread" as const, channelId: "C_RD_ANY", slug: entry.slug, threadKey: thread, meta };
  const wizardDoor = slackRuntimeDoor("wizard", { actor: ADMIN, admission: admitted });
  const selection = async () => [await pins.getThreadEngine(entry.slug, thread), await poolOf(entry.slug, thread)];

  // One usable Codex license: Any license stays stored, so a license added later is used.
  await storeSlackRuntime(wizardDoor, at, { selection: { engine: "codex", licensePool: "any" } });
  assert.deepEqual(await selection(), ["codex", "any"]);
  // Any license beside a license that is not the harness's own sign-in keeps that license.
  const work = license("Work"), second = license("Second");
  await storeSlackRuntime(slackRuntimeDoor("settings", { actor: ADMIN, admission: admitted }), at, { selection: { engine: work, licensePool: "any" } });
  assert.deepEqual(await selection(), [work, "any"]);
  await storeSlackRuntime(slackRuntimeDoor("shortcut", { actor: ADMIN }), at, { selection: { engine: work, licensePool: "any" }, model: "", effort: "low" });
  assert.deepEqual(await selection(), [work, "any"]);
  // The switch card's pin takes the conversation's own pool for the harness along.
  await pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: "codex", meta: { ...effectiveMeta(meta), engine: "codex", licensePool: [second] }, actor: ADMIN, channelId: "C_RD_ANY" });
  assert.deepEqual(await selection(), ["codex", [second]]);

  // `/resume` adopts a session into a thread whose pin names a license that was switched off
  // since: the pin is rewritten with its pool as it was, and run time skips what cannot run.
  await pins.setThreadEngine(entry.slug, thread, work, { licensePool: [second] });
  switchOff(second);
  await storeSlackRuntime(resumeDoor({ intake: "slack-pipeline", actor: ADMIN }), at, { selection: { engine: work, licensePool: [second] } });
  assert.deepEqual(await selection(), [work, [second]]);
  const from = mark();
  await storeSlackRuntime(resumeDoor({ intake: "slack-pipeline", actor: ADMIN }), at, { selection: { engine: "codex", licensePool: "" } });
  assert.deepEqual(await selection(), ["codex", ""]);
  assert.deepEqual(auditSince(from).map((row: any) => [row.source, row.changed.map((change: any) => change.key)]), [["slack-resume", ["runtime.license"]]]);
});

for (const [engine, model] of [["claude", "sonnet"], ["codex", "gpt-6.1-terra"]]) {
  test(`Slack Settings saves a model on an existing disabled ${engine} pin`, async () => {
    const channelId = `C_RD_OFF_${engine.toUpperCase()}`;
    const entry = await conversation(channelId, `rd-off-${engine}`, { engine });
    const meta = await store.getChannelMeta(entry.slug);
    const thread = "1910000000.000059";
    const state = { channelId, slug: entry.slug, threadTs: thread, ownerId: MEMBER };
    const admission = admitClicker(slackWith([MEMBER]), channelId, entry.slug, MEMBER);
    const pick = (field: string, value: string) => slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, admission, field, value });

    await pins.setThreadEngine(entry.slug, thread, engine, { licensePool: "any" });
    switchOff(engine);
    const from = mark();
    await pick("model", model);
    assert.deepEqual(await pinOf(entry.slug, thread), [engine, model, ""]);
    assert.equal(await poolOf(entry.slug, thread), "any");
    assert.deepEqual(auditSince(from).map((row: any) => [row.author, row.source, row.changed]), [
      [MEMBER, "slack-settings", [{ key: "runtime.model", from: "", to: model }]],
    ]);
    await assert.rejects(pick("engine", engine), /disabled|no longer enabled/i);
  });
}

test("a model or an effort picked on a thread whose pin was switched off since is stored, as it was before the layer", async () => {
  const thread = "1910000000.000060";
  const entry = await conversation("C_RD_OFF", "rd-off");
  const meta = await store.getChannelMeta(entry.slug);
  const at = { scope: "thread" as const, channelId: "C_RD_OFF", slug: entry.slug, threadKey: thread, meta };
  await pins.setThreadEngine(entry.slug, thread, "codex");
  await pins.setThreadEffort(entry.slug, thread, "high");
  switchOff("codex");
  // The doors check a license only when a pick names one; these name none.
  await storeSlackRuntime(slackRuntimeDoor("wizard", { actor: ADMIN, admission: admitted }), at, { model: "gpt-6.1-terra" });
  assert.deepEqual(await pinOf(entry.slug, thread), ["codex", "gpt-6.1-terra", "high"]);
  await storeSlackRuntime(slackRuntimeDoor("settings", { actor: ADMIN, admission: admitted }), at, { model: "", effort: "low" });
  assert.deepEqual(await pinOf(entry.slug, thread), ["codex", "", "low"]);
  // Leaving the pin is never refused because of the license being left.
  await storeSlackRuntime(slackRuntimeDoor("wizard", { actor: ADMIN, admission: admitted }), at, { selection: { engine: "", licensePool: "" }, model: "", effort: "" });
  assert.deepEqual(await pinOf(entry.slug, thread), ["", "", ""]);
  // The conversation's default the same way: "Use defaults" on a harness that was switched off.
  await store.saveChannelMeta(entry.slug, { ...meta, engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  const stored = await store.getChannelMeta(entry.slug);
  await storeSlackRuntime(slackRuntimeDoor("wizard", { actor: ADMIN, admission: admitted }), { scope: "channel", channelId: "C_RD_OFF", slug: entry.slug, meta: stored }, { selection: { engine: "", licensePool: "" }, model: "", effort: "" });
  const after = await store.getChannelMeta(entry.slug);
  assert.deepEqual([after.engine || "", after.model || "", after.effort || ""], ["", "", ""]);
});

test("a door a click opens must hand over its own admission; only a door a message opens is admitted by its intake", () => {
  for (const kind of ["wizard", "settings"] as const) {
    assert.throws(() => (slackRuntimeDoor as any)(kind, { actor: MEMBER }), /needs its own admission of the clicking person/, kind);
    assert.equal(slackRuntimeDoor(kind, { actor: MEMBER, admission: admitted }).admission, admitted);
  }
  assert.equal(typeof slackRuntimeDoor("shortcut", { actor: MEMBER }).admission, "function");
  assert.equal(typeof resumeDoor({ intake: "slack-pipeline", actor: MEMBER }).admission, "function");
  // The Settings writes that only the handler makes refuse to run without its check.
  const entry = { slug: "rd-none" }, state = { channelId: "C_RD_NONE", slug: "rd-none", threadTs: "1910000000.000070", ownerId: MEMBER };
  return Promise.all([
    assert.rejects(slackApp.applyChannelRuntimeSelection({ entry, meta: {}, state, actorId: MEMBER, field: "engine", value: "codex" }), /needs the caller's own admission/),
    assert.rejects(slackApp.clearThreadRuntimeSelection({ entry, meta: {}, state, actorId: MEMBER }), /needs the caller's own admission/),
  ]).then(() => {});
});

test("a Settings click lists the conversation's members once more, right before the write, and never skips that check", async () => {
  const thread = "1910000000.000080";
  const entry = await conversation("C_RD_ONCE", "rd-once");
  const meta = await store.getChannelMeta(entry.slug);
  const state = { channelId: "C_RD_ONCE", slug: entry.slug, threadTs: thread, ownerId: MEMBER };
  let members = [ADMIN, MEMBER], listed = 0;
  const client = { conversations: { members: async () => { listed += 1; return { members, response_metadata: {} }; } } };
  // The handler's own check for the click, then the admission it hands the layer.
  const click = async () => {
    await slackApp.channelSettingsContext(client, { channelId: "C_RD_ONCE", userId: MEMBER, expectedSlug: entry.slug, verifyMembership: true });
    return slackApp.settingsClickAdmission(admitClicker(client, "C_RD_ONCE", entry.slug, MEMBER));
  };
  await slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "codex", admission: await click() });
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "codex");
  assert.equal(listed, 2, "the handler's listing and one more at the write");
  // Leaving between the handler's check and the write is still caught: the write's check is real.
  const admission = await click();
  members = [ADMIN];
  await assert.rejects(slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "claude", admission }), /no longer a member of this channel/);
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "codex");
  // Two picks in quick succession, both made on the page as it was painted, are both taken: a
  // write is its rows beside whatever the others hold by then, as before the layer, and the
  // second is not refused as stale.
  members = [ADMIN, MEMBER];
  const from = mark();
  await Promise.all([
    slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "model", value: "gpt-6.1-terra", admission: await click() }),
    slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "effort", value: "high", admission: await click() }),
  ]);
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "codex");
  // One row per write, the settings layer's; the page writes none of its own any more.
  assert.equal(auditSince(from, "thread_setting_changed").length, 2);
  assert.deepEqual(auditSince(from, "thread_runtime_updated"), []);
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
  assert.deepEqual(auditSince(from, "thread_runtime_updated"), [], "the page writes no row of its own");

  // The same person, admitted again, changes the thread through the same call.
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
  await slackApp.applyThreadRuntimeSelection({ entry, meta, state, actorId: MEMBER, field: "engine", value: "codex", admission: present });
  assert.equal(await pins.getThreadEngine(entry.slug, thread), "codex");
});

test("the wizard's door asks again at the write: a card painted for someone who has since lost access stores nothing, and a default picked in a thread is one admitted change", async () => {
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
  assert.deepEqual(auditSince(from), []);

  // "This channel" picked inside a thread is ONE change: the conversation's default and what it
  // does to that thread are admitted together, once, right before the write. A member who is
  // approved when the click is admitted and loses the approval right after the conversation's
  // write made an admitted change: the thread follows the default it was picked in, as part of
  // the same change, with its own row. (The wizard once made a second write here, which asked
  // again and left the conversation changed and the thread not.)
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
  await pins.setThreadEngine(entry.slug, thread, "claude");
  await pins.setThreadModel(entry.slug, thread, "haiku");
  ephemerals.length = 0;
  const stop = onConfigChange((change: any) => {
    if (change.kind === "channel-meta" && change.slug === entry.slug) void store.setUser(MEMBER, { name: "Member", approved: false, isAdmin: false });
  });
  const second = mark();
  try {
    await wizard.handleModelWizard({
      ack: async () => {}, body: { user: { id: MEMBER }, channel: { id: "C_RD_WIZ" }, container: { channel_id: "C_RD_WIZ", message_ts: "1910000000.000201" } },
      action: { action_id: "cg_mw_engine_codex", value: JSON.stringify({ s: "c", t: thread }) }, client, respond: async () => {},
    });
  } finally { stop(); }
  assert.equal((await store.getChannelMeta(entry.slug)).engine, "codex");
  assert.deepEqual(auditSince(second, "channel_meta_changed").map((row: any) => row.author), [MEMBER]);
  assert.deepEqual(ephemerals, []);
  assert.deepEqual(await pinOf(entry.slug, thread), ["", "", ""], "the thread follows the default picked in it");
  assert.deepEqual(auditSince(second).map((row: any) => [row.author, row.door, row.source]), [[MEMBER, "menu", "slack-runtime-picker"]]);
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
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
  await assert.rejects(slackApp.applyChannelRuntimeSelection({ entry, meta: current, state, actorId: ADMIN, field: "engine", value: "codex", admission: admitted }), lock);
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
