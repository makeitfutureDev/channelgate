// A conversation's posture (mode, Auto, Clean, network, skill model swap), its access settings and
// its approved harnesses, as the settings layer declares and writes them
// (src/gateway/settings/posture.ts, access.ts, policy.ts): the whole door matrix, who may change
// each, and what the one writer of each group stores.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import type { DoorContext, SettingDefinition, SettingDoor, SettingRefusal, SettingsChangeResult, SettingValue } from "../src/gateway/settings/types.ts";

ensureTestEnv();
await import("./fixtures/shipped-model-lists.ts");
const { SETTINGS, SETTING_DOORS } = await import("../src/gateway/settings/registry.ts");
const { doorRuleOf } = await import("../src/gateway/settings/authority.ts");
const { changeSettings, describeSettings } = await import("../src/gateway/settings/service.ts");
const { POSTURE_SETTINGS } = await import("../src/gateway/settings/posture.ts");
const { ACCESS_SETTINGS } = await import("../src/gateway/settings/access.ts");
const { POLICY_SETTINGS } = await import("../src/gateway/settings/policy.ts");
const { getChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const fx = await import("./fixtures/settings-fixture.ts");
const { PEOPLE, doorOf, person } = fx;

type Loose = Record<string, unknown>;
const metaOf = async (slug: string) => (await getChannelMeta(slug)) as Loose;
const patch = patchChannelMeta as unknown as (slug: string, patch: Loose) => Promise<unknown>;
const refusalOf = (result: SettingsChangeResult): SettingRefusal => {
  if (!result.ok) return result.refusal;
  assert.fail(`expected a refusal, got ${JSON.stringify(result)}`);
};
const okOf = (result: SettingsChangeResult) => {
  if (!result.ok) assert.fail(`expected a stored change, got ${JSON.stringify(result.refusal)}`);
  return result;
};

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
await fx.seedPeople();

// ── The door matrix, as a whole ───────────────────────────────────────────────────────────────
const summary = (definition: SettingDefinition, door: SettingDoor, from: SettingValue, to: SettingValue): string => {
  const rule = doorRuleOf(definition, doorOf(door, person(PEOPLE.admin, { origin: "slack_foreground" })), { scope: "channel", from, to });
  if (rule === "open") return "open";
  if ("excluded" in rule) return "excluded";
  if ("card" in rule) return `card:${rule.card}`;
  return `stricter:${rule.stricter}`;
};

test("every posture, access and policy setting names what each door does with it", () => {
  const keys = [...POSTURE_SETTINGS, ...ACCESS_SETTINGS, ...POLICY_SETTINGS].map((definition) => definition.key);
  for (const key of keys) assert.ok(SETTINGS.get(key), key);
  const matrix: Record<string, Record<string, string>> = {};
  for (const key of keys) {
    const definition = SETTINGS.get(key)!;
    const sample: [SettingValue, SettingValue] = definition.kind === "toggle" ? [false, true] : definition.key === "posture.mode" ? ["read", "worker"] : ["a", "b"];
    matrix[key] = Object.fromEntries(SETTING_DOORS.map((door) => [door, summary(definition, door, ...sample)]));
  }
  const every = (tool: string, voice = "excluded") => ({ command: "open", menu: "open", activity: "open", admin: "open", voice, tool });
  assert.deepEqual(matrix, {
    // On the agent's door (0.7.3, `change_setting`) the mode and Auto are an organization admin's,
    // as the single-switch tools they replace were.
    "posture.mode": every("stricter:admin"),
    "posture.auto": every("stricter:admin"),
    "posture.lean": every("excluded"),
    "posture.network": every("stricter:admin"),
    "posture.skillSwap": every("open"),
    "access.who": every("excluded"),
    "access.managePolicy": every("excluded"),
    "access.managers": every("excluded"),
    "access.namedUsers": every("excluded"),
    "access.excluded": every("excluded"),
    "policy.approvedHarnesses": every("open"),
  });
  // The agent enters or leaves Admin mode only with an organization admin's approval card.
  const mode = SETTINGS.get("posture.mode")!;
  assert.equal(summary(mode, "tool", "worker", "admin"), "card:admin");
  assert.equal(summary(mode, "tool", "admin", "read"), "card:admin");
  assert.equal(summary(mode, "menu", "worker", "admin"), "open");
});

test("who may change each: the posture is an admin's (a DM's owner keeps its mode and Auto), access a manager's, the harness lock an admin's", () => {
  const rule = (key: string, from: SettingValue, to: SettingValue) => SETTINGS.get(key)!.authority("channel", { from, to });
  assert.equal(rule("posture.mode", "worker", "admin"), "admin");
  assert.equal(rule("posture.mode", "admin", "admin"), "owner-or-admin");
  assert.equal(rule("posture.mode", "admin", "read"), "owner-or-admin");
  assert.equal(rule("posture.auto", false, true), "owner-or-admin");
  // Clean and the network switch are an organization admin's everywhere, a direct message included.
  for (const key of ["posture.lean", "posture.network"]) {
    assert.equal(rule(key, false, true), "admin", key);
    assert.equal(rule(key, true, false), "admin", key);
  }
  // Skill model swap follows the VPN's rule: in an older direct message an organization admin's.
  assert.equal(rule("posture.skillSwap", false, true), "owner-or-manager-strict");
  for (const definition of ACCESS_SETTINGS) assert.equal(definition.authority("channel", { from: "", to: "" }), "manager", definition.key);
  assert.equal(rule("policy.approvedHarnesses", "all", ["harness:claude"]), "admin");
  for (const definition of [...POSTURE_SETTINGS, ...ACCESS_SETTINGS, ...POLICY_SETTINGS]) assert.equal(definition.readable?.("channel"), "participant", definition.key);
  assert.equal(SETTINGS.get("policy.approvedHarnesses")!.optionsReadable, "admin");
});

// ── The posture writer ────────────────────────────────────────────────────────────────────────
const change = (target: Loose, changes: { key: string; value: unknown }[], door: DoorContext) => changeSettings({ target, scope: "channel", changes }, door);

test("a mode change stores one coherent set of flags, whichever setting asked", async () => {
  const at = await fx.channel({ adminMode: false, allowBash: true, autoMode: true, cleanMode: true });
  const manager = doorOf("menu", person(PEOPLE.admin));
  const read = okOf(await change(at, [{ key: "posture.mode", value: "read" }], manager));
  assert.deepEqual(read.changed.map((outcome) => [outcome.key, outcome.from, outcome.to]), [["posture.mode", "worker", "read"], ["posture.auto", true, false]]);
  const stored = await metaOf(at.slug);
  assert.deepEqual([stored.adminMode, stored.allowBash, stored.autoMode, stored.cleanMode, stored.profile], [false, false, false, true, "read"]);
  // Auto on Read-only selects Worker.
  okOf(await change(at, [{ key: "posture.auto", value: "on" }], manager));
  assert.deepEqual([(await metaOf(at.slug)).allowBash, (await metaOf(at.slug)).autoMode], [true, true]);
  // Network and skill swap are switches of their own.
  okOf(await change(at, [{ key: "posture.network", value: true }, { key: "posture.skillSwap", value: "on" }], manager));
  assert.deepEqual([(await metaOf(at.slug)).allowNetwork, (await metaOf(at.slug)).skillRuntimeSwap, (await metaOf(at.slug)).autoMode], [true, true, true]);
});

test("a form that carries the stored mode beside one switch writes only that switch (no profile appears)", async () => {
  // Slack's Settings page and the Teams / Google Chat Apply submit the whole posture form: the
  // stored mode rides along unchanged beside the switch that was clicked.
  const at = await fx.channel({ profile: null, adminMode: false, allowBash: true, autoMode: false, cleanMode: false });
  const admin = doorOf("menu", person(PEOPLE.admin));
  const form = (lean: boolean) => [
    { key: "posture.mode", value: "worker" }, { key: "posture.auto", value: false }, { key: "posture.lean", value: lean },
    { key: "posture.network", value: false }, { key: "posture.skillSwap", value: false },
  ];
  okOf(await change(at, form(true), admin));
  let stored = await metaOf(at.slug);
  assert.equal(stored.cleanMode, true);
  assert.equal(stored.profile ?? null, null, "ticking Clean does not write the mode");
  okOf(await change(at, form(false), admin));
  stored = await metaOf(at.slug);
  assert.deepEqual([stored.cleanMode, stored.profile ?? null, stored.allowBash, stored.adminMode], [false, null, true, false], "unticking it neither");
  // Naming the mode alone still settles its canonical flags.
  okOf(await change(at, [{ key: "posture.mode", value: "worker" }], admin));
});

test("the carried mode still settles its flags when they differ, beside a switch that changes", async () => {
  // A legacy record in Worker by Auto alone (no shell flag, no profile). The form carries Worker
  // and turns Auto off: without the mode's own flags that would leave Read-only.
  const at = await fx.channel({ profile: null, adminMode: false, allowBash: false, autoMode: true, cleanMode: false });
  const admin = doorOf("menu", person(PEOPLE.admin));
  okOf(await change(at, [{ key: "posture.mode", value: "worker" }, { key: "posture.auto", value: false }, { key: "posture.lean", value: false }], admin));
  const stored = await metaOf(at.slug);
  assert.deepEqual([stored.adminMode, stored.allowBash, stored.autoMode, stored.profile], [false, true, false, "worker"], "Worker kept, and stored by name because its flags settled");
  // A stored name that disagrees with the mode a turn reads is settled by the carried mode too.
  const stale = await fx.channel({ profile: "read", adminMode: false, allowBash: true, autoMode: false, cleanMode: false });
  okOf(await change(stale, [{ key: "posture.mode", value: "worker" }, { key: "posture.lean", value: true }], admin));
  assert.deepEqual([(await metaOf(stale.slug)).profile, (await metaOf(stale.slug)).cleanMode], ["worker", true]);
});

test("only an organization admin changes a channel's mode, Auto, Clean and network; a manager keeps skill swap", async () => {
  const at = await fx.channel({ adminMode: false, allowBash: true, autoMode: false, cleanMode: false });
  const manager = doorOf("menu", person(PEOPLE.manager)), admin = doorOf("menu", person(PEOPLE.admin));
  const refused = refusalOf(await change(at, [{ key: "posture.mode", value: "admin" }], manager));
  assert.deepEqual([refused.code, refused.needs], ["authority", "admin"]);
  assert.equal((await metaOf(at.slug)).adminMode, false);
  for (const [key, value] of [["posture.mode", "read"], ["posture.auto", true]] as const) {
    const no = refusalOf(await change(at, [{ key, value }], manager));
    assert.deepEqual([no.code, no.key, no.needs], ["authority", key, "owner-or-admin"], key);
    // Worded for a shared conversation: nobody there owns it.
    assert.equal(no.text, "Only organization admins change a shared conversation's mode, Auto and Clean.", key);
  }
  for (const key of ["posture.lean", "posture.network"]) {
    const no = refusalOf(await change(at, [{ key, value: true }], manager));
    assert.deepEqual([no.code, no.key, no.needs, no.text], ["authority", key, "admin", "Only organization admins can change that."], key);
  }
  okOf(await change(at, [{ key: "posture.skillSwap", value: true }], manager));
  okOf(await change(at, [{ key: "posture.mode", value: "admin" }], admin));
  assert.equal((await metaOf(at.slug)).adminMode, true);
  // A manager can neither leave Admin mode nor touch its options; an admin can.
  assert.equal(refusalOf(await change(at, [{ key: "posture.mode", value: "worker" }], manager)).needs, "owner-or-admin");
  okOf(await change(at, [{ key: "posture.auto", value: true }], admin));
  okOf(await change(at, [{ key: "posture.mode", value: "worker" }], admin));
  assert.deepEqual([(await metaOf(at.slug)).adminMode, (await metaOf(at.slug)).autoMode, (await metaOf(at.slug)).skillRuntimeSwap], [false, true, true]);
});

test("the agent enters Admin mode only through an admin's approval card", async () => {
  const at = await fx.channel();
  const tool = (extra: Partial<DoorContext> = {}) => doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" }), extra);
  const refused = refusalOf(await change(at, [{ key: "posture.mode", value: "admin" }], tool()));
  assert.deepEqual([refused.code, refused.needs], ["card", "admin"]);
  okOf(await change(at, [{ key: "posture.mode", value: "admin" }], tool({ cardApproved: true })));
  assert.equal((await metaOf(at.slug)).adminMode, true);
  // A run nobody started changes nothing.
  const scheduled = refusalOf(await change(at, [{ key: "posture.auto", value: true }], doorOf("tool", person(PEOPLE.admin, { origin: "schedule" }))));
  assert.equal(scheduled.code, "door");
});

test("a direct message that follows a template reads its posture from it, and a change makes it custom", async () => {
  saveSettings({ dmTemplates: { user: { adminMode: false, allowBash: true, autoMode: false, cleanMode: true, allowNetwork: true } } });
  const at = await fx.directMessage(PEOPLE.owner);
  await patch(at.slug, { template: "user", allowBash: false, cleanMode: false, allowNetwork: false });
  const owner = doorOf("menu", person(PEOPLE.owner));
  const views = await describeSettings(at, owner, { scope: "channel", group: "posture" });
  const lean = views.find((view) => view.key === "posture.lean")!;
  assert.deepEqual([lean.value, lean.inheritedFrom], [true, "template"]);
  okOf(await change(at, [{ key: "posture.auto", value: true }], owner));
  const stored = await metaOf(at.slug);
  // It keeps what it got from the template as its own, beside the change.
  assert.deepEqual([stored.template, stored.autoMode, stored.allowBash, stored.cleanMode, stored.allowNetwork], ["custom", true, true, true, true]);
  // Only the person whose direct message it is changes it.
  const refused = refusalOf(await change(at, [{ key: "posture.auto", value: false }], doorOf("menu", person(PEOPLE.member))));
  assert.equal(refused.code, "authority");
});

// ── The access writer ─────────────────────────────────────────────────────────────────────────
test("access settings: managers change them, named people must be current members, a DM has none", async () => {
  const at = await fx.channel({ access: "approved" });
  const members = async (ids: string[]) => ids.filter((id) => id !== PEOPLE.owner);
  const manager = doorOf("menu", person(PEOPLE.manager), { members });
  const outsider = refusalOf(await change(at, [{ key: "access.namedUsers", value: [PEOPLE.member, PEOPLE.owner] }], manager));
  assert.match(outsider.text, /current human members/);
  okOf(await change(at, [{ key: "access.namedUsers", value: [PEOPLE.member] }, { key: "access.managePolicy", value: "members" }], manager));
  const stored = await metaOf(at.slug);
  assert.deepEqual([stored.allowedUsers, stored.manageAccess], [[PEOPLE.member], "members"]);
  // A participant who does not manage it may not.
  const notManager = await fx.channel();
  assert.equal(refusalOf(await change(notManager, [{ key: "access.who", value: "admins" }], doorOf("menu", person(PEOPLE.member), { members }))).code, "authority");
  // Locking it names the person who locked it, and the answer says so.
  const locked = okOf(await change(notManager, [{ key: "access.who", value: "none" }], doorOf("menu", person(PEOPLE.manager), { members })));
  assert.deepEqual((await metaOf(notManager.slug)).allowedUsers, [PEOPLE.manager]);
  assert.ok(locked.notes.some((note) => /You were added to the named members/.test(note)), JSON.stringify(locked.notes));
  const dm = await fx.directMessage(PEOPLE.owner);
  refusalOf(await change(dm, [{ key: "access.who", value: "admins" }], doorOf("menu", person(PEOPLE.admin), { members })));
  assert.equal((await metaOf(dm.slug)).access ?? "approved", "approved");
  // The voice agent and the agent's tools do not change who may use a conversation.
  assert.equal(refusalOf(await change(at, [{ key: "access.who", value: "admins" }], doorOf("voice", person(PEOPLE.admin)))).code, "door");
});

// ── The approved harnesses ────────────────────────────────────────────────────────────────────
test("the approved harnesses: an organization admin's setting, never leaving out the license the conversation runs on", async () => {
  const at = await fx.channel();
  assert.equal(refusalOf(await change(at, [{ key: "policy.approvedHarnesses", value: ["harness:claude"] }], doorOf("menu", person(PEOPLE.manager)))).code, "authority");
  const unknown = refusalOf(await change(at, [{ key: "policy.approvedHarnesses", value: ["nothing-like-this"] }], doorOf("menu", person(PEOPLE.admin))));
  assert.match(unknown.text, /not an entry I can approve/);
  // A list that leaves out what the conversation runs on now is refused.
  const leavesOut = refusalOf(await change(at, [{ key: "policy.approvedHarnesses", value: ["harness:codex"] }], doorOf("menu", person(PEOPLE.admin))));
  assert.match(leavesOut.text, /currently runs on .*which that list leaves out/);
  assert.equal((await metaOf(at.slug)).approvedEngines ?? null, null);
  okOf(await change(at, [{ key: "policy.approvedHarnesses", value: "harness:claude" }], doorOf("menu", person(PEOPLE.admin))));
  assert.deepEqual((await metaOf(at.slug)).approvedEngines, ["harness:claude"]);
  okOf(await change(at, [{ key: "policy.approvedHarnesses", value: "all" }], doorOf("menu", person(PEOPLE.admin))));
  assert.equal((await metaOf(at.slug)).approvedEngines ?? null, null);
});

// ── The generated commands: /mode, /auto, /lean, /network on every chat system ────────────────
test("the settings' typed commands show and change the posture through the layer, on both intakes", async () => {
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  const { parseSettingCommand } = await import("../src/gateway/settings/setting-commands.ts");
  assert.deepEqual(parseSettingCommand("channel  on"), { channel: true, value: "on" });
  assert.deepEqual(parseSettingCommand(""), { channel: false, value: "" });
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    const at = await fx.channel({ adminMode: false, allowBash: true, autoMode: false, cleanMode: false });
    const say = async (actor: string, name: string, arg: string) => {
      const said: string[] = [];
      const meta = await metaOf(at.slug);
      const handled = await COMMANDS.dispatch({ name, arg }, { intake, channelId: at.channelId, slug: at.slug, sessionKey: "1.0", actor, isAdmin: actor === PEOPLE.admin, meta },
        async (reply) => { said.push((reply as { text?: string }).text || ""); });
      assert.equal(handled, true, `/${name} ${arg} on ${intake}`);
      return said.join("\n");
    };
    assert.match(await say(PEOPLE.member, "mode", ""), /^Mode: Worker\. Change it with \/mode/);
    assert.match(await say(PEOPLE.manager, "auto", "on"), /^Nothing was changed: Only organization admins change a shared conversation's mode, Auto and Clean\.$/);
    assert.equal((await metaOf(at.slug)).autoMode, false);
    assert.match(await say(PEOPLE.manager, "mode", "admin"), /^Nothing was changed: Only organization admins/);
    assert.match(await say(PEOPLE.admin, "auto", "channel on"), /^✅ Auto is now on for this conversation/);
    assert.equal((await metaOf(at.slug)).autoMode, true);
    assert.match(await say(PEOPLE.admin, "auto", "on"), /^Auto is already on\./);
    assert.match(await say(PEOPLE.admin, "lean", "default"), /has no default to follow/);
    // Changing Clean for the conversation requires the scope word.
    assert.match(await say(PEOPLE.admin, "lean", "on"), /^Nothing was changed: Type \/clean-mode channel on/);
    assert.equal(Boolean((await metaOf(at.slug)).cleanMode), false);
    assert.match(await say(PEOPLE.admin, "clean-mode", "channel on"), /^✅ Clean is now on for this conversation/);
    assert.equal((await metaOf(at.slug)).cleanMode, true);
    assert.match(await say(PEOPLE.admin, "lean", "channel off"), /^✅ Clean is now off/);
    assert.equal((await metaOf(at.slug)).cleanMode, false);
    // A bare /mode says what each mode does and whether the network switch is enforced here.
    const shown = await say(PEOPLE.member, "mode", "");
    assert.match(shown, /\nNow: Worker · Auto/);
    assert.match(shown, /• read — read-only/);
    assert.match(shown, /Network is a separate switch/);
    assert.match(await say(PEOPLE.admin, "network", "maybe"), /^Nothing was changed: Use on or off\./);
    assert.match(await say(PEOPLE.admin, "mode", "read"), /^✅ Mode is now Read-only/);
    const stored = await metaOf(at.slug);
    assert.deepEqual([stored.allowBash, stored.autoMode], [false, false], "the one mode function: Read-only clears Auto");
  }
});

// ── The network switch in a person's own direct message ──────────────────────────────────────
test("a direct message's owner who is no organization admin cannot turn the network on, on any door; an admin can", async () => {
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  const dm = await fx.directMessage(PEOPLE.owner);
  await patch(dm.slug, { template: "custom", allowNetwork: false });
  const typed = async (actor: string, arg: string) => {
    const said: string[] = [];
    await COMMANDS.dispatch({ name: "network", arg }, { intake: "platform-ingest", channelId: dm.channelId, slug: dm.slug, sessionKey: "1.0", actor, isAdmin: actor === PEOPLE.admin, meta: await metaOf(dm.slug) },
      async (reply) => { said.push((reply as { text?: string }).text || ""); });
    return said.join("\n");
  };
  assert.equal(await typed(PEOPLE.owner, "on"), "Nothing was changed: Only organization admins can change that.");
  for (const door of ["activity", "menu", "command"] as const) {
    const no = refusalOf(await change(dm, [{ key: "posture.network", value: true }], doorOf(door, person(PEOPLE.owner))));
    assert.deepEqual([no.code, no.needs], ["authority", "admin"], door);
  }
  assert.equal(Boolean((await metaOf(dm.slug)).allowNetwork), false);
  // The owner keeps their own direct message's Auto (today's behaviour, pending the owner's call).
  okOf(await change(dm, [{ key: "posture.auto", value: true }], doorOf("activity", person(PEOPLE.owner))));
  okOf(await change(dm, [{ key: "posture.network", value: true }], doorOf("activity", person(PEOPLE.admin))));
  assert.equal((await metaOf(dm.slug)).allowNetwork, true);
  assert.match(await typed(PEOPLE.admin, "off"), /^✅ Network is now off/);
});

// ── Clean in a person's own direct message ────────────────────────────────────────────────────
test("a direct message's owner who is no organization admin cannot change Clean, on any door; an admin can, and the agent never does", async () => {
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  const dm = await fx.directMessage(PEOPLE.owner);
  await patch(dm.slug, { template: "custom", cleanMode: false });
  const typed = async (actor: string, arg: string) => {
    const said: string[] = [];
    for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
      await COMMANDS.dispatch({ name: "lean", arg }, { intake, channelId: dm.channelId, slug: dm.slug, sessionKey: "1.0", actor, isAdmin: actor === PEOPLE.admin, meta: await metaOf(dm.slug) },
        async (reply) => { said.push((reply as { text?: string }).text || ""); });
    }
    return said;
  };
  assert.deepEqual(await typed(PEOPLE.owner, "channel on"), Array(2).fill("Nothing was changed: Only organization admins can change that."));
  for (const door of ["activity", "menu", "command"] as const) {
    for (const value of [true, false]) {
      await patch(dm.slug, { cleanMode: !value });
      const no = refusalOf(await change(dm, [{ key: "posture.lean", value }], doorOf(door, person(PEOPLE.owner))));
      assert.deepEqual([no.code, no.key, no.needs, no.text], ["authority", "posture.lean", "admin", "Only organization admins can change that."], `${door} → ${value}`);
      assert.equal(Boolean((await metaOf(dm.slug)).cleanMode), !value, "nothing stored");
    }
  }
  // A Clean-on direct message stays on, and the owner still changes its mode and Auto beside it.
  await patch(dm.slug, { cleanMode: true });
  okOf(await change(dm, [{ key: "posture.auto", value: true }, { key: "posture.lean", value: true }], doorOf("menu", person(PEOPLE.owner))));
  assert.deepEqual([(await metaOf(dm.slug)).autoMode, (await metaOf(dm.slug)).cleanMode], [true, true]);
  // An organization admin changes it on every door, the admin console included.
  okOf(await change(dm, [{ key: "posture.lean", value: false }], doorOf("activity", person(PEOPLE.admin))));
  okOf(await change(dm, [{ key: "posture.lean", value: true }], doorOf("menu", person(PEOPLE.admin))));
  okOf(await change(dm, [{ key: "posture.lean", value: false }], doorOf("admin", { accountId: "admin-console", principal: "admin-console", trusted: true })));
  assert.equal(Boolean((await metaOf(dm.slug)).cleanMode), false);
  assert.match((await typed(PEOPLE.admin, "channel on"))[0], /^✅ Clean is now on for this conversation/);
  assert.equal((await metaOf(dm.slug)).cleanMode, true);
  // The agent's tools never change Clean, for an organization admin either.
  const tool = refusalOf(await change(dm, [{ key: "posture.lean", value: false }], doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" }))));
  assert.equal(tool.code, "door");
  assert.match(tool.text, /^Clean is changed by an organization admin/);
  assert.equal((await metaOf(dm.slug)).cleanMode, true);
});

test("a request made through another conversation is refused in words that name no voice call", async () => {
  const { DELEGATED_REFUSAL } = await import("../src/gateway/settings/authority.ts");
  const at = await fx.channel({ adminMode: false, allowBash: true, autoMode: false });
  const refused = refusalOf(await change(at, [{ key: "posture.auto", value: true }], doorOf("tool", person(PEOPLE.admin, { origin: "dm_request" }))));
  assert.deepEqual([refused.code, refused.text], ["door", DELEGATED_REFUSAL]);
  assert.doesNotMatch(refused.text, /voice/i);
  // The voice door itself keeps its own words.
  assert.match(refusalOf(await change(at, [{ key: "posture.auto", value: true }], doorOf("voice", person(PEOPLE.admin)))).text, /^The voice agent changes only/);
});

// ── What the brief's test list still asked for ───────────────────────────────────────────────
test("a manager whose grant is revoked between the form and the save changes nothing: the write judges them again", async () => {
  const { prepareSettingsChange } = await import("../src/gateway/settings/service.ts");
  const at = await fx.channel({ access: "approved", manageAccess: "members" });
  const members = async (ids: string[]) => ids;
  const prepared = await prepareSettingsChange({ target: at, scope: "channel", changes: [{ key: "access.who", value: "admins" }] }, doorOf("menu", person(PEOPLE.manager), { members }));
  assert.ok(!("refusal" in prepared), JSON.stringify(prepared));
  // The grant goes away after the person saw an editable form, before the write.
  await patch(at.slug, { manageAccess: "admins" });
  const refused = refusalOf(await (prepared as { commit(): Promise<SettingsChangeResult> }).commit());
  assert.deepEqual([refused.code, refused.needs], ["authority", "manager"]);
  assert.equal((await metaOf(at.slug)).access ?? "approved", "approved");
});

test("tightening who may use a conversation says how many named members it took off", async () => {
  const at = await fx.channel({ access: "approved", manageAccess: "members", allowedUsers: [PEOPLE.member, PEOPLE.owner, PEOPLE.admin] });
  const members = async (ids: string[]) => ids;
  const done = okOf(await change(at, [{ key: "access.who", value: "admins" }], doorOf("menu", person(PEOPLE.manager), { members })));
  const stored = (await metaOf(at.slug)).allowedUsers as string[];
  assert.ok(!stored.includes(PEOPLE.member) && !stored.includes(PEOPLE.owner), JSON.stringify(stored));
  assert.ok(done.notes.some((note) => /^Admins only: 2 previously admitted members were removed from the named members\./.test(note)), JSON.stringify(done.notes));
});

test("the voice agent changes none of a conversation's posture, and says so in words", async () => {
  const at = await fx.channel({ adminMode: false, allowBash: true, autoMode: false, allowNetwork: false });
  const voice = doorOf("voice", person(PEOPLE.admin));
  for (const [key, value] of [["posture.mode", "read"], ["posture.mode", "admin"], ["posture.auto", true], ["posture.auto", false], ["posture.lean", true], ["posture.network", true], ["posture.skillSwap", true], ["policy.approvedHarnesses", "all"]] as const) {
    const no = refusalOf(await change(at, [{ key, value }], voice));
    assert.equal(no.code, "door", `${key} → ${String(value)}`);
    assert.match(no.text, /^The voice agent changes only what a thread runs on\b/, key);
  }
  const stored = await metaOf(at.slug);
  assert.deepEqual([stored.allowBash, Boolean(stored.autoMode), Boolean(stored.allowNetwork)], [true, false, false]);
});
