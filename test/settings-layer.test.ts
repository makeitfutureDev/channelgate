// The settings layer (src/gateway/settings/): who may change a setting, what each door does with
// one, what never leaves the layer of a secret, and what is checked again at the write. The
// settings used here that are not runtime settings exist only in test/fixtures/settings-fixture.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import type { AuthorityRule, DoorRule, PreparedChange, SettingActor, SettingDefinition, SettingRefusal, SettingsChangeResult } from "../src/gateway/settings/types.ts";
import type { Origin } from "../src/gateway/origins.ts";

ensureTestEnv();
const { authorityRefusal, mayChange, standingAt, stricterDoorRule } = await import("../src/gateway/settings/authority.ts");
const { SETTINGS, SETTING_DOORS, createSettingsRegistry, defineSetting } = await import("../src/gateway/settings/registry.ts");
const { RUNTIME_CHANNEL_SCOPE_LATER, RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { settingOutcome } = await import("../src/gateway/settings/service.ts");
const { SettingProblem } = await import("../src/gateway/settings/refusal.ts");
const { changedNotice } = await import("../src/gateway/settings/wording.ts");
const { DELEGATED_ORIGINS, INTERACTIVE_ORIGINS, RUN_ORIGINS } = await import("../src/gateway/origins.ts");
const { getChannelMeta, getUser, patchChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const fx = await import("./fixtures/settings-fixture.ts");
const { MEMORY, PEOPLE, PROFILE, REPLY_MENTIONS, TOOLBOX_KEY, doorOf, person } = fx;

type Loose = Record<string, unknown>;
const patchMeta = patchChannelMeta as unknown as (slug: string, patch: Loose) => Promise<unknown>;
const metaOf = async (slug: string) => (await getChannelMeta(slug)) as Loose;
const refusalOf = (result: SettingsChangeResult | PreparedChange | { refusal: SettingRefusal }): SettingRefusal => {
  if ("refusal" in result) return result.refusal;
  assert.fail(`expected a refusal, got ${JSON.stringify(result)}`);
};
const prepared = (result: PreparedChange | { refusal: SettingRefusal }): PreparedChange => {
  if ("refusal" in result) assert.fail(`expected a prepared change, got ${JSON.stringify(result.refusal)}`);
  return result;
};

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
await fx.seedPeople();
const layer = fx.testService();

// A session of a conversation that is never stored: what a typed command works on.
let sessions = 0;
const session = () => { const slug = `settings-layer-session-${++sessions}`; return { channelId: `C0LAYER${sessions}`, slug, sessionKey: "root", meta: { engine: "claude" } }; };
const effortHigh = [{ key: RUNTIME_EFFORT, value: "high" }];

// ── Authority ─────────────────────────────────────────────────────────────────────────────────
test("the authority matrix: every rule against every kind of actor", () => {
  const channel = { manageAccess: "custom", managers: [PEOPLE.manager] };
  const ownDm = { isDM: true, type: "im", dmUserId: PEOPLE.owner };
  const member = { isAdmin: false, isApproved: true }, admin = { isAdmin: true, isApproved: true };
  const standing = (roles: { isAdmin: boolean; isApproved: boolean }, actor: SettingActor, meta: Loose) => standingAt(roles, actor, meta, { userId: actor.accountId });
  const actors: Record<string, { actor: SettingActor; standing: ReturnType<typeof standingAt> | null }> = {
    "organization admin": { actor: person(PEOPLE.admin), standing: standing(admin, person(PEOPLE.admin), channel) },
    "approved member who manages": { actor: person(PEOPLE.manager), standing: standing(member, person(PEOPLE.manager), channel) },
    "approved member who does not manage": { actor: person(PEOPLE.member), standing: standing(member, person(PEOPLE.member), channel) },
    "direct-message owner": { actor: person(PEOPLE.owner), standing: standing(member, person(PEOPLE.owner), ownDm) },
    "organization admin in another person's direct message": { actor: person(PEOPLE.admin), standing: standing(admin, person(PEOPLE.admin), ownDm) },
    "run API": { actor: { accountId: "api", principal: "api", trusted: false }, standing: null },
    agent: { actor: { accountId: "agent:one", principal: "agent", trusted: true }, standing: null },
    // The roles are an organization admin's: an account nothing authenticated still satisfies no rule.
    "untrusted person": { actor: person(PEOPLE.admin, { trusted: false }), standing: standing(admin, person(PEOPLE.admin, { trusted: false }), channel) },
    "admin console": { actor: { accountId: "admin-ui", principal: "admin-console", trusted: true }, standing: null },
  };
  const rules: AuthorityRule[] = ["participant", "owner-or-manager", "manager", "admin", "self", "operator"];
  const expected: Record<string, boolean[]> = {
    //                                                       participant  owner-or-manager  manager  admin  self   operator
    "organization admin":                                    [true,       true,             true,    true,  true,  false],
    "approved member who manages":                           [true,       true,             true,    false, true,  false],
    "approved member who does not manage":                   [true,       false,            false,   false, true,  false],
    "direct-message owner":                                  [true,       true,             false,   false, true,  false],
    "organization admin in another person's direct message": [true,       false,            false,   true,  true,  false],
    "run API":                                               [true,       true,             true,    true,  false, false],
    agent:                                                   [false,      false,            false,   false, false, false],
    "untrusted person":                                      [false,      false,            false,   false, false, false],
    "admin console":                                         [true,       true,             true,    true,  true,  true],
  };
  assert.deepEqual(Object.keys(actors), Object.keys(expected));
  for (const [name, { actor, standing: at }] of Object.entries(actors)) {
    assert.deepEqual(rules.map((rule) => mayChange(rule, at, actor)), expected[name], name);
  }
  // `self` is the person the setting belongs to, never somebody else.
  assert.equal(mayChange("self", standingAt(admin, person(PEOPLE.admin), channel, { userId: PEOPLE.member }), person(PEOPLE.admin)), false);
  for (const rule of rules) assert.match(authorityRefusal(rule), /\.$/);
});

test("an account the gateway did not authenticate changes nothing, even a setting open to every participant", async () => {
  const at = session();
  const result = await layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, doorOf("command", person(PEOPLE.admin, { trusted: false })));
  assert.equal(refusalOf(result).code, "authority");
  assert.deepEqual(fx.threadRows(at.slug, "root"), {});
});

test("`participant` reads nobody's record: the acting account needs none", async () => {
  const at = session();
  const result = await layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, doorOf("command", person("U0NOBODY")));
  assert.equal(result.ok, true);
  assert.equal(await getUser("U0NOBODY"), null);
  assert.equal(await getChannelMeta(at.slug), null);
  assert.deepEqual(fx.threadRows(at.slug, "root"), { effort: "high" });
});

// ── The tool door ─────────────────────────────────────────────────────────────────────────────
test("the tool door refuses every origin that is not a turn a person is watching", async () => {
  const named: Origin[] = ["schedule", "background_agent", "memory_review", "msteams_meeting_transcript", "continuation", "recovery", "diagnosis", "agent_message"];
  const notInteractive = RUN_ORIGINS.filter((origin) => !(INTERACTIVE_ORIGINS as readonly Origin[]).includes(origin));
  for (const origin of named) assert.ok(notInteractive.includes(origin), origin);
  for (const origin of notInteractive) {
    const at = session(), door = doorOf("tool", person(PEOPLE.admin, { origin }));
    const refusal = refusalOf(await layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, door));
    assert.equal(refusal.code, "door", origin);
    assert.match(refusal.text, /not from scheduled or background work/, origin);
    assert.deepEqual(fx.threadRows(at.slug, "root"), {}, origin);
    assert.deepEqual(await layer.describeSettings(at, door), [], origin);
    assert.deepEqual(await layer.settingOptions(RUNTIME_EFFORT, "thread", at, door), [], origin);
    assert.ok("excluded" in (await layer.doorRuleFor(RUNTIME_EFFORT, "thread", at, door) as { excluded: string }), origin);
  }
  for (const origin of (INTERACTIVE_ORIGINS as readonly Origin[]).filter((item) => !(DELEGATED_ORIGINS as readonly Origin[]).includes(item))) {
    const at = session();
    assert.equal((await layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, doorOf("tool", person(PEOPLE.member, { origin })))).ok, true, origin);
  }
});

test("a tool-door actor without an origin is a wiring error, never a refusal", async () => {
  const at = session();
  await assert.rejects(layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, doorOf("tool", person(PEOPLE.admin))), TypeError);
  await assert.rejects(layer.describeSettings(at, doorOf("tool", person(PEOPLE.admin))), TypeError);
});

test("a delegated origin on the tool door gets the stricter of the tool and the voice entries", async () => {
  // Memory: open through a tool, an organization admin's by voice.
  const stricter = { stricter: "admin", why: fx.VOICE_WHY };
  for (const origin of DELEGATED_ORIGINS as readonly Origin[]) {
    const at = await fx.channel({ memory: false });
    const asManager = doorOf("tool", person(PEOPLE.manager, { origin }));
    assert.deepEqual(await layer.doorRuleFor(MEMORY, "channel", at, asManager, { value: true }), stricter, origin);
    const refusal = refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }] }, asManager));
    assert.deepEqual([refusal.code, refusal.needs], ["authority", "admin"], origin);
    assert.equal((await metaOf(at.slug)).memory, false, origin);
    assert.equal((await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }] }, doorOf("tool", person(PEOPLE.admin, { origin })))).ok, true, origin);
  }
  // The same manager in a turn they started themselves: the tool entry alone.
  const at = await fx.channel({ memory: false });
  const direct = doorOf("tool", person(PEOPLE.manager, { origin: "slack_foreground" }));
  assert.equal(await layer.doorRuleFor(MEMORY, "channel", at, direct, { value: true }), "open");
  assert.equal((await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }] }, direct)).ok, true);

  const card: DoorRule = { card: "manage", needs: "manager", why: "" }, shut: DoorRule = { excluded: "no" };
  assert.equal(stricterDoorRule("open", shut), shut);
  assert.equal(stricterDoorRule(card, { stricter: "admin", why: "" }), card);
  assert.deepEqual(stricterDoorRule({ stricter: "manager", why: "a" }, { stricter: "admin", why: "b" }), { stricter: "admin", why: "b" });
  assert.equal(stricterDoorRule(shut, card), shut);
});

// ── The registry ──────────────────────────────────────────────────────────────────────────────
test("the registry fails closed", () => {
  const base = SETTINGS.get(RUNTIME_EFFORT)!;
  const copy = (changes: Partial<SettingDefinition>): SettingDefinition => ({ ...base, ...changes });
  assert.throws(() => createSettingsRegistry([base, copy({})]), /declared twice/);
  const fiveDoors: Loose = { ...base.doors }; delete fiveDoors.voice;
  assert.throws(() => createSettingsRegistry([copy({ key: "test.fiveDoors", doors: fiveDoors as SettingDefinition["doors"] })]), /does not say what the voice door does with it/);
  assert.throws(() => defineSetting(copy({ key: "test.fiveDoors", doors: fiveDoors as SettingDefinition["doors"] })), /every definition names all six doors/);
  assert.throws(() => createSettingsRegistry([copy({ key: "test.extraDoor", doors: { ...base.doors, email: "open" } as SettingDefinition["doors"] })]), /names a door that does not exist: email/);
  assert.throws(() => createSettingsRegistry([copy({ key: "effort" })]), /Invalid setting key/);
  assert.throws(() => createSettingsRegistry([copy({ key: "test.noScope", scopes: [] })]), /declares no scope/);
  const command = { name: "tune", aliases: ["tn"], usage: "/tune" };
  assert.throws(() => createSettingsRegistry([copy({ key: "test.one", command }), copy({ key: "test.two", command: { name: "tune", usage: "/tune" } })]), /Command \/tune is declared by two settings/);
  assert.throws(() => createSettingsRegistry([copy({ key: "test.one", command }), copy({ key: "test.two", command: { name: "other", aliases: ["tn"], usage: "/other" } })]), /Command \/tn is declared by two settings/);

  // Only a setting with a definition exists: a stored field's name is no key.
  for (const key of ["engine", "model", "adminMode", "constructor", "__proto__", ""]) assert.equal(SETTINGS.get(key), null, key);
  assert.deepEqual(SETTINGS.all().map((definition) => definition.key), [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]);
  assert.deepEqual(SETTINGS.inGroup("runtime").length, 4);
  // The runtime commands stay declared in the command registry (src/gateway/commands.ts).
  assert.deepEqual(SETTINGS.commands(), []);
  assert.deepEqual(layer.registry.commands(), [{ name: "memory", aliases: ["mem"], usage: "/memory on|off", setting: MEMORY }]);
  assert.deepEqual([...SETTING_DOORS], ["command", "menu", "activity", "admin", "voice", "tool"]);
});

test("an unknown key is refused before anything else is looked at", async () => {
  const at = await fx.channel();
  const stored = await metaOf(at.slug);
  for (const key of ["memory", "test.nothing", "constructor"]) {
    const refusal = refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }, { key, value: true }] }, doorOf("menu", person(PEOPLE.admin))));
    assert.deepEqual([refusal.code, refusal.key], ["unknown", key]);
  }
  assert.deepEqual(await metaOf(at.slug), stored); // the change named beside it was not written either
  const wrongScope = refusalOf(await layer.changeSettings({ scope: "thread", target: { ...at, sessionKey: "root" }, changes: [{ key: MEMORY, value: false }] }, doorOf("menu", person(PEOPLE.admin))));
  assert.equal(wrongScope.code, "not-applicable");
});

// ── Door rules ────────────────────────────────────────────────────────────────────────────────
test("a door rule that depends on the direction of the change, and a card rule without an approved card", async () => {
  const at = await fx.channel({ memory: false });
  const activity = (actor: SettingActor, extra = {}) => doorOf("activity", actor, extra);
  const turnOn = { scope: "channel" as const, target: at, changes: [{ key: MEMORY, value: true }] };
  const turnOff = { ...turnOn, changes: [{ key: MEMORY, value: false }] };
  const card = { card: "manage", needs: "manager", why: fx.CARD_WHY };

  assert.deepEqual(await layer.doorRuleFor(MEMORY, "channel", at, activity(person(PEOPLE.manager)), { value: true }), card);
  assert.equal(await layer.doorRuleFor(MEMORY, "channel", at, activity(person(PEOPLE.manager)), { value: false }), "open");
  // Turning it on from the Activity page: refused without the card, whoever asks.
  for (const who of [PEOPLE.manager, PEOPLE.admin]) {
    const refusal = refusalOf(await layer.changeSettings(turnOn, activity(person(who))));
    assert.deepEqual([refusal.code, refusal.needs, refusal.text], ["card", "manager", fx.CARD_WHY]);
  }
  assert.equal((await metaOf(at.slug)).memory, false);
  // After a human click the change is prepared again; the person who clicked must be who the card needs.
  const notManager = refusalOf(await layer.changeSettings(turnOn, activity(person(PEOPLE.member), { cardApproved: true })));
  assert.deepEqual([notManager.code, notManager.needs], ["authority", "manager"]);
  const done = await layer.changeSettings(turnOn, activity(person(PEOPLE.manager), { cardApproved: true }));
  assert.equal(done.ok, true);
  assert.equal((await metaOf(at.slug)).memory, true);
  // The view says why it cannot be edited here, and the other direction needs no card.
  const view = (await layer.describeSettings(at, activity(person(PEOPLE.manager)), { keys: [MEMORY] }))[0];
  assert.deepEqual([view.value, view.editable, view.reason], [true, true, ""]);
  assert.equal((await layer.changeSettings(turnOff, activity(person(PEOPLE.manager)))).ok, true);
  assert.equal((await metaOf(at.slug)).memory, false);
  // The same change through the menu needs no card at all.
  assert.equal((await layer.changeSettings(turnOn, doorOf("menu", person(PEOPLE.manager)))).ok, true);
});

test("a value equal to the stored one is no change: no card, no authority, no write", async () => {
  const at = await fx.channel({ memory: true });
  const before = fx.events("channel_meta_changed").length;
  // Somebody who may not change it, through the door that needs a card for it.
  const same = await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }] }, doorOf("activity", person(PEOPLE.member)));
  assert.deepEqual(same, { ok: true, changed: [], notes: [] });
  assert.equal(fx.events("channel_meta_changed").length, before);
  assert.equal(refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: MEMORY, value: false }] }, doorOf("activity", person(PEOPLE.member)))).code, "authority");
});

// ── Secrets ───────────────────────────────────────────────────────────────────────────────────
const OLD_SECRET = "old-toolbox-key-7Qm4", NEW_SECRET = "new-toolbox-key-9Zx2";

test("a secret's value never leaves the layer: outcome, expected, read-back, refusal, audit row", async () => {
  const at = await fx.channel({ makeToolboxKey: OLD_SECRET });
  const menu = doorOf("menu", person(PEOPLE.manager));
  const request = { scope: "channel" as const, target: at, changes: [{ key: TOOLBOX_KEY, value: NEW_SECRET }] };
  const leaks = (value: unknown) => { const text = JSON.stringify(value) ?? ""; return text.includes(OLD_SECRET) || text.includes(NEW_SECRET) || text.includes("7Qm4") || text.includes("9Zx2"); };

  const plan = prepared(await layer.prepareSettingsChange(request, menu));
  assert.deepEqual(plan.outcomes.map(({ key, from, to, effective }) => ({ key, from, to, effective })), [{ key: TOOLBOX_KEY, from: { configured: true }, to: { configured: true }, effective: { configured: true } }]);
  assert.deepEqual(plan.expected, { makeToolboxKey: { configured: true } });
  assert.equal(plan.readBack, "Change Toolbox key from set to set.");
  assert.equal(leaks([plan.outcomes, plan.expected, plan.readBack]), false);

  const done = await plan.commit();
  assert.equal(done.ok, true);
  assert.equal(leaks(done), false);
  assert.equal((await metaOf(at.slug)).makeToolboxKey, NEW_SECRET);

  // Refusals: somebody who may not change it, a value its definition rejects by repeating it, a stale form.
  const denied = refusalOf(await layer.changeSettings({ ...request, changes: [{ key: TOOLBOX_KEY, value: OLD_SECRET }] }, doorOf("menu", person(PEOPLE.member))));
  assert.equal(denied.code, "authority");
  const short = refusalOf(await layer.changeSettings({ ...request, changes: [{ key: TOOLBOX_KEY, value: "9Zx2-short" }] }, menu));
  assert.deepEqual([short.code, short.text], ["invalid", "That value was not accepted."]);
  const stale = refusalOf(await layer.changeSettings({ ...request, changes: [{ key: TOOLBOX_KEY, value: "" }], expected: { makeToolboxKey: { configured: false } } }, menu));
  assert.equal(stale.code, "stale");
  assert.equal(leaks([denied, short, stale]) || JSON.stringify(short).includes("9Zx2-short"), false);
  assert.equal((await metaOf(at.slug)).makeToolboxKey, NEW_SECRET);

  // Clearing it, with what the form showed.
  const cleared = await layer.changeSettings({ ...request, changes: [{ key: TOOLBOX_KEY, value: "" }], expected: { makeToolboxKey: { configured: true } } }, menu);
  assert.deepEqual(cleared.ok && cleared.changed.map(({ from, to, said }) => ({ from, to, said })), [{ from: { configured: true }, to: { configured: false }, said: "Toolbox key: not set" }]);
  assert.equal(leaks(fx.everyEventText()), false);
});

test("a secret on a shared surface: the change is refused and the input is not listed", async () => {
  const at = await fx.channel({ makeToolboxKey: OLD_SECRET });
  for (const door of ["command", "menu", "voice"] as const) {
    const shared = doorOf(door, person(PEOPLE.admin), { surface: "shared" });
    const refusal = refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: TOOLBOX_KEY, value: NEW_SECRET }] }, shared));
    assert.equal(refusal.code, "door", door);
    assert.equal(JSON.stringify(refusal).includes(NEW_SECRET), false, door);
    assert.equal((await layer.describeSettings(at, shared)).some((view) => view.key === TOOLBOX_KEY), false, door);
    assert.ok("excluded" in (await layer.doorRuleFor(TOOLBOX_KEY, "channel", at, shared, { value: NEW_SECRET }) as { excluded: string }), door);
  }
  assert.equal((await metaOf(at.slug)).makeToolboxKey, OLD_SECRET);
});

test("a secret in a view: { configured } everywhere, the last four characters only on a private menu, Activity and the admin page", async () => {
  const at = await fx.channel({ makeToolboxKey: OLD_SECRET });
  const shows: Record<string, boolean> = { menu: true, activity: true, admin: true, command: false, voice: false };
  for (const [door, last4] of Object.entries(shows)) {
    const view = (await layer.describeSettings(at, doorOf(door as "menu", person(PEOPLE.admin)), { keys: [TOOLBOX_KEY] }))[0];
    assert.deepEqual([view.value, view.effective, view.said], [{ configured: true }, { configured: true }, "Toolbox key: set"], door);
    assert.equal(view.last4, last4 ? "7Qm4" : undefined, door);
    assert.equal(JSON.stringify(view).includes(OLD_SECRET), false, door);
  }
  const tool = (await layer.describeSettings(at, doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" })), { keys: [TOOLBOX_KEY] }))[0];
  assert.equal(tool.last4, undefined);
});

// A secret outcome cannot hold a string: this is checked by `npm run check:types`, never run.
export const compileTimeOnly = () => {
  const secret = { key: TOOLBOX_KEY, label: "Toolbox key", kind: "secret" } as const;
  settingOutcome(secret, "channel", { from: { configured: true }, to: { configured: false } });
  // @ts-expect-error the value of a secret is not an outcome
  settingOutcome(secret, "channel", { from: "old-toolbox-key", to: { configured: true } });
  // @ts-expect-error nor is the new one
  settingOutcome(secret, "channel", { from: { configured: true }, to: "new-toolbox-key" });
  // @ts-expect-error and a plain setting's outcome is never a secret's state
  settingOutcome({ key: MEMORY, label: "Memory", kind: "toggle" } as const, "channel", { from: true, to: { configured: true } });
};

// ── Reading ───────────────────────────────────────────────────────────────────────────────────
test("the read rules: an excluded door shows nothing of the setting, options sit behind optionsReadable", async () => {
  const at = await fx.channel({ profile: "careful" });
  const options = [{ value: "standard", label: "Standard" }, { value: "careful", label: "Careful" }];
  // Not offered on the Activity page nor through a tool.
  for (const door of [doorOf("activity", person(PEOPLE.admin)), doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" }))]) {
    assert.equal((await layer.describeSettings(at, door, { scope: "channel" })).some((view) => view.key === PROFILE), false, door.door);
    assert.deepEqual(await layer.settingOptions(PROFILE, "channel", at, door), [], door.door);
    assert.equal(refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: PROFILE, value: "standard" }] }, door)).code, "door", door.door);
  }
  // Everybody in the conversation reads it; only who may change it can edit; only an admin sees the list.
  const asMember = (await layer.describeSettings(at, doorOf("menu", person(PEOPLE.member)), { keys: [PROFILE] }))[0];
  assert.deepEqual([asMember.value, asMember.effective, asMember.options, asMember.editable, asMember.reason],
    ["careful", "careful", null, false, authorityRefusal("manager")]);
  assert.deepEqual(await layer.settingOptions(PROFILE, "channel", at, doorOf("menu", person(PEOPLE.member))), []);
  const asManager = (await layer.describeSettings(at, doorOf("menu", person(PEOPLE.manager)), { keys: [PROFILE] }))[0];
  assert.deepEqual([asManager.options, asManager.editable], [null, true]);
  const asAdmin = (await layer.describeSettings(at, doorOf("menu", person(PEOPLE.admin)), { keys: [PROFILE] }))[0];
  assert.deepEqual([asAdmin.options, asAdmin.editable, asAdmin.said], [options, true, "Profile: careful"]);
  assert.deepEqual(await layer.settingOptions(PROFILE, "channel", at, doorOf("menu", person(PEOPLE.admin))), options);
  // A setting whose reading is its change authority is not listed for somebody who lacks it.
  assert.equal((await layer.describeSettings(at, doorOf("menu", person(PEOPLE.member)), { scope: "channel" })).some((view) => view.key === TOOLBOX_KEY), false);
  // The door's own admission comes before any of it.
  const shut = doorOf("menu", person(PEOPLE.admin), { admission: async () => { throw new Error("You are not in this conversation."); } });
  await assert.rejects(layer.describeSettings(at, shut), /You are not in this conversation\./);
  await assert.rejects(layer.settingOptions(PROFILE, "channel", at, shut), /You are not in this conversation\./);
});

test("person scope: a read is the actor's own account whoever the door names; only the admin console reads another's", async () => {
  const set = setUser as unknown as (id: string, patch: Loose) => Promise<unknown>;
  await set(PEOPLE.member, { replyMentions: false });
  await set(PEOPLE.manager, { replyMentions: true });
  const read = async (actor: SettingActor, userId?: string) => (await layer.describeSettings({ ...(userId ? { userId } : {}) }, doorOf("menu", actor), { scope: "person" })).map((view) => [view.key, view.value]);
  assert.deepEqual(await read(person(PEOPLE.member), PEOPLE.manager), [[REPLY_MENTIONS, false]]);
  assert.deepEqual(await read(person(PEOPLE.manager), PEOPLE.member), [[REPLY_MENTIONS, true]]);
  assert.deepEqual(await read(person(PEOPLE.member)), [[REPLY_MENTIONS, false]]);
  assert.deepEqual(await read({ accountId: "admin-ui", principal: "admin-console", trusted: true }, PEOPLE.manager), [[REPLY_MENTIONS, true]]);
  // The run API is nobody's `self`.
  assert.deepEqual(await read({ accountId: "api", principal: "api", trusted: false }, PEOPLE.manager), []);

  // A change that names nobody is to the actor's own account, and its event says which door.
  const own = await layer.changeSettings({ scope: "person", target: {}, changes: [{ key: REPLY_MENTIONS, value: true }] }, doorOf("voice", person(PEOPLE.member)));
  assert.equal(own.ok, true);
  assert.equal(((await getUser(PEOPLE.member)) as Loose).replyMentions, true);
  assert.deepEqual(fx.events("user_setting_changed").at(-1), { event: "user_setting_changed", channel: "", author: PEOPLE.member, slug: "", data: { setting: REPLY_MENTIONS, via: "voice" } });
  // Somebody else's is refused, never redirected.
  const other = refusalOf(await layer.changeSettings({ scope: "person", target: { userId: PEOPLE.manager }, changes: [{ key: REPLY_MENTIONS, value: false }] }, doorOf("menu", person(PEOPLE.admin))));
  assert.deepEqual([other.code, other.needs], ["authority", "self"]);
  assert.equal(((await getUser(PEOPLE.manager)) as Loose).replyMentions, true);
  // A settings change never creates an account.
  const nobody = refusalOf(await layer.changeSettings({ scope: "person", target: {}, changes: [{ key: REPLY_MENTIONS, value: true }] }, doorOf("menu", person("U0SETNOBODY"))));
  assert.equal(nobody.code, "not-applicable");
  assert.equal(await getUser("U0SETNOBODY"), null);
});

// ── Checked again at the write ────────────────────────────────────────────────────────────────
test("thread scope: somebody whose admission fails between prepare and commit is refused", async () => {
  const at = session();
  let inConversation = true;
  const door = doorOf("command", person(PEOPLE.member), { admission: async () => { if (!inConversation) throw new Error("You are no longer in this conversation."); } });
  const plan = prepared(await layer.prepareSettingsChange({ scope: "thread", target: at, changes: effortHigh }, door));
  inConversation = false;
  const refusal = refusalOf(await plan.commit());
  assert.deepEqual([refusal.code, refusal.text], ["authority", "You are no longer in this conversation."]);
  assert.deepEqual(fx.threadRows(at.slug, "root"), {});
  assert.equal(fx.events("thread_setting_changed").some((row) => row.slug === at.slug), false);
  // And at prepare, the same refusal before any value is looked at.
  const atPrepare = refusalOf(await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_EFFORT, value: "no-such-effort" }] }, door));
  assert.deepEqual([atPrepare.code, atPrepare.text], ["authority", "You are no longer in this conversation."]);
});

test("channel scope: a manager whose grant is removed between prepare and commit is refused, also through channelPatch", async () => {
  const at = await fx.channel({ memory: false });
  const door = doorOf("menu", person(PEOPLE.manager));
  const request = { scope: "channel" as const, target: at, changes: [{ key: MEMORY, value: true }] };

  const plan = prepared(await layer.prepareSettingsChange(request, door));
  const folded = prepared(await layer.prepareSettingsChange(request, door));
  const granted = await metaOf(at.slug);
  assert.deepEqual(folded.channelPatch(structuredClone(granted)), { memory: true });

  await patchMeta(at.slug, { managers: [] });
  const refusal = refusalOf(await plan.commit());
  assert.deepEqual([refusal.code, refusal.needs], ["authority", "manager"]);
  assert.equal((await metaOf(at.slug)).memory, false);

  // A door that folds the keys into a larger write of its own cannot skip the check: it is made
  // on the record handed in, the one being replaced.
  assert.throws(() => folded.channelPatch({ ...granted, managers: [] }), (error: unknown) => error instanceof SettingProblem && error.problem.code === "authority" && error.problem.needs === "manager");
  assert.deepEqual(folded.channelPatch({ ...granted, managers: [PEOPLE.manager] }), { memory: true });
  assert.throws(() => prepared(plan).channelPatch({ ...granted, managers: [PEOPLE.member] }), SettingProblem);
});

test("channel scope: an organization admin demoted between prepare and commit is refused; roles are read at the write", async () => {
  const set = setUser as unknown as (id: string, patch: Loose) => Promise<unknown>;
  const demoted = "U0SETDEMOTED";
  await set(demoted, { name: "Demoted", approved: true, isAdmin: true });
  const at = await fx.channel({ memory: false, managers: [] });
  const request = { scope: "channel" as const, target: at, changes: [{ key: MEMORY, value: true }] };
  const plan = prepared(await layer.prepareSettingsChange(request, doorOf("menu", person(demoted))));
  const folded = prepared(await layer.prepareSettingsChange(request, doorOf("menu", person(demoted))));
  await set(demoted, { isAdmin: false });
  assert.equal(refusalOf(await plan.commit()).code, "authority");
  const stored = await metaOf(at.slug);
  assert.throws(() => folded.channelPatch(structuredClone(stored)), SettingProblem);
  assert.equal((await metaOf(at.slug)).memory, false);
  // The conversation's record decides, not the one a door resolved for reading.
  const lenient = refusalOf(await layer.changeSettings({ ...request, target: { ...at, meta: { manageAccess: "members", memory: false } } }, doorOf("menu", person(PEOPLE.member))));
  assert.deepEqual([lenient.code, lenient.needs], ["authority", "manager"]);
});

test("channel scope: a change made on values that are no longer stored is refused as stale", async () => {
  const at = await fx.channel({ memory: false });
  const door = doorOf("menu", person(PEOPLE.manager));
  const plan = prepared(await layer.prepareSettingsChange({ scope: "channel", target: at, changes: [{ key: MEMORY, value: true }], expected: { memory: false } }, door));
  assert.deepEqual(plan.expected, { memory: false });
  await patchMeta(at.slug, { memory: true });
  const refusal = refusalOf(await plan.commit());
  assert.deepEqual([refusal.code, refusal.detail], ["stale", { kind: "stale" }]);
  // A conversation without a record has no settings to change.
  const missing = refusalOf(await layer.changeSettings({ scope: "channel", target: { channelId: "C0SETMISSING", slug: "settings-layer-missing", meta: { memory: false } }, changes: [{ key: MEMORY, value: true }] }, doorOf("admin", { accountId: "admin-ui", principal: "admin-console", trusted: true })));
  assert.equal(missing.code, "not-applicable");
  assert.equal(await getChannelMeta("settings-layer-missing"), null);
});

// ── The audit row and the notice line ─────────────────────────────────────────────────────────
test("a change to a session writes exactly one `thread_setting_changed` row, naming the door and the source", async () => {
  const at = session();
  const before = fx.events("thread_setting_changed").length;
  const result = await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6-sol" }] },
    doorOf("voice", person(PEOPLE.member), { source: "voice-call" }));
  assert.equal(result.ok, true);
  const rows = fx.events("thread_setting_changed").slice(before);
  assert.deepEqual(rows, [{ event: "thread_setting_changed", channel: at.channelId, author: PEOPLE.member, slug: at.slug, data: { thread: "root", door: "voice", source: "voice-call", changed: [
    { key: RUNTIME_HARNESS, from: "", to: "codex" },
    { key: RUNTIME_LICENSE, from: [], to: ["codex"] },
    { key: RUNTIME_MODEL, from: "", to: "gpt-6-sol" },
  ] } }]);
  // The same values again change nothing: no second row.
  const again = await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, doorOf("voice", person(PEOPLE.member), { source: "voice-call" }));
  assert.deepEqual(again, { ok: true, changed: [], notes: [] });
  // Neither does a refused one.
  assert.equal((await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_EFFORT, value: "no-such-effort" }] }, doorOf("voice", person(PEOPLE.member)))).ok, false);
  assert.equal(fx.events("thread_setting_changed").length, before + 1);
});

test("the notice line is posted only when the door asks for it, and only for a change", async () => {
  const posted: { channelId: string; sessionKey: string; text: string }[] = [];
  const announcing = fx.testService({ post: async (notice) => { posted.push(notice); } });
  const at = session();
  const request = { scope: "thread" as const, target: at, changes: effortHigh };
  const quiet = await announcing.changeSettings(request, doorOf("activity", person(PEOPLE.member)));
  assert.equal(quiet.ok, true);
  assert.equal(posted.length, 0);
  // Nothing changes: nothing is posted either.
  await announcing.changeSettings(request, doorOf("activity", person(PEOPLE.member), { announce: true }));
  assert.equal(posted.length, 0);
  const loud = await announcing.changeSettings({ ...request, changes: [{ key: RUNTIME_EFFORT, value: "low" }] }, doorOf("activity", person(PEOPLE.member), { announce: true }));
  assert.equal(loud.ok, true);
  assert.deepEqual(posted, [{ channelId: at.channelId, sessionKey: "root", text: loud.ok ? changedNotice(loud.changed, "thread") : "" }]);
  assert.equal(posted[0].text, "Settings changed for this session: Effort is now low.");
  // A refused change says nothing, and a notice that cannot be posted does not undo the change.
  await announcing.changeSettings({ ...request, changes: [{ key: RUNTIME_EFFORT, value: "no-such-effort" }] }, doorOf("activity", person(PEOPLE.member), { announce: true }));
  assert.equal(posted.length, 1);
  const failing = fx.testService({ post: async () => { throw new Error("the chat system is away"); } });
  const stored = await failing.changeSettings(request, doorOf("activity", person(PEOPLE.member), { announce: true }));
  assert.equal(stored.ok, true);
  assert.deepEqual(fx.threadRows(at.slug, "root"), { effort: "high" });

  // At conversation scope the line goes to the conversation, not to a thread.
  const channel = await fx.channel({ memory: false });
  await announcing.changeSettings({ scope: "channel", target: channel, changes: [{ key: MEMORY, value: true }] }, doorOf("menu", person(PEOPLE.manager), { announce: true }));
  assert.deepEqual(posted.at(-1), { channelId: channel.channelId, sessionKey: "", text: "Settings changed for this conversation: Memory is now on." });
});

test("the runtime settings: the exact rule of every door at every scope", () => {
  const later = { excluded: RUNTIME_CHANNEL_SCOPE_LATER };
  assert.equal(RUNTIME_CHANNEL_SCOPE_LATER, "opened by 073-settings-runtime-rules after owner decision 1");
  const expected: Record<string, Record<string, unknown>> = {
    thread: { command: "open", menu: "open", activity: "open", admin: { excluded: "the admin dashboard changes what a conversation runs on, not one session" }, voice: "open", tool: "open" },
    channel: { command: "open", menu: "open", activity: later, admin: "open", voice: later, tool: later },
  };
  for (const key of [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]) {
    const definition = SETTINGS.get(key)!;
    assert.deepEqual([definition.group, [...definition.scopes], definition.writer, definition.command], ["runtime", ["thread", "channel"], "runtime", undefined], key);
    for (const scope of ["thread", "channel"] as const) {
      // Every participant, to read and to change (the rule before the layer).
      assert.equal(definition.authority(scope, { from: "", to: "x" }), "participant", key);
      assert.equal(definition.readable?.(scope), "participant", key);
      const rules = Object.fromEntries(SETTING_DOORS.map((door) => {
        const entry = definition.doors[door];
        return [door, typeof entry === "function" ? entry({ scope, from: "", to: "x" }) : entry];
      }));
      assert.deepEqual(rules, expected[scope], `${key} at ${scope}`);
    }
  }
});
