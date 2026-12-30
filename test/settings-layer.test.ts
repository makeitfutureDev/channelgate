// The settings layer (src/gateway/settings/): who may change a setting, what each door does with
// one, what never leaves the layer of a secret, and what is checked again at the write. The
// settings used here that are not runtime settings exist only in test/fixtures/settings-fixture.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import type { AuthorityRule, DoorRule, PreparedChange, SettingActor, SettingDefinition, SettingRefusal, SettingsChangeResult } from "../src/gateway/settings/types.ts";
import type { Origin } from "../src/gateway/origins.ts";
import type { SettingWriter } from "../src/gateway/settings/service.ts";

ensureTestEnv();
const { authorityRefusal, mayChange, standingAt, stricterDoorRule } = await import("../src/gateway/settings/authority.ts");
const { SETTINGS, SETTING_DOORS, createSettingsRegistry, defineSetting } = await import("../src/gateway/settings/registry.ts");
const { RUNTIME_TOOL_THREAD_ONLY, RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { SettingsReadRefused, createSettingsService, settingOutcome } = await import("../src/gateway/settings/service.ts");
const { SettingProblem } = await import("../src/gateway/settings/refusal.ts");
const { setThreadRuntimeOverrides } = await import("../src/gateway/thread-engine.js");
const { changedNotice } = await import("../src/gateway/settings/wording.ts");
const { DELEGATED_ORIGINS, RUN_ORIGINS, reachesSettings } = await import("../src/gateway/origins.ts");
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

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });
await fx.seedPeople();
const layer = fx.testService();

// A session of a conversation that is never stored: what a typed command works on.
let sessions = 0;
const session = () => { const slug = `settings-layer-session-${++sessions}`; return { channelId: `C0LAYER${sessions}`, slug, sessionKey: "root", meta: { engine: "claude" } }; };
const effortHigh = [{ key: RUNTIME_EFFORT, value: "high" }];

// ── Authority ─────────────────────────────────────────────────────────────────────────────────
test("the authority matrix: every rule against every kind of actor", () => {
  const channel = { manageAccess: "custom", managers: [PEOPLE.manager] };
  // A direct message stored before its manager rule was recorded (no manageAccess: admins-only), and one created today.
  const ownDm = { isDM: true, type: "im", dmUserId: PEOPLE.owner };
  const ownNewDm = { ...ownDm, manageAccess: "members" };
  const member = { isAdmin: false, isApproved: true }, admin = { isAdmin: true, isApproved: true };
  const standing = (roles: { isAdmin: boolean; isApproved: boolean }, actor: SettingActor, meta: Loose) => standingAt(roles, actor, meta, { userId: actor.accountId });
  const actors: Record<string, { actor: SettingActor; standing: ReturnType<typeof standingAt> | null }> = {
    "organization admin": { actor: person(PEOPLE.admin), standing: standing(admin, person(PEOPLE.admin), channel) },
    "approved member who manages": { actor: person(PEOPLE.manager), standing: standing(member, person(PEOPLE.manager), channel) },
    "approved member who does not manage": { actor: person(PEOPLE.member), standing: standing(member, person(PEOPLE.member), channel) },
    "direct-message owner": { actor: person(PEOPLE.owner), standing: standing(member, person(PEOPLE.owner), ownDm) },
    "owner of a direct message that names its manager rule": { actor: person(PEOPLE.owner), standing: standing(member, person(PEOPLE.owner), ownNewDm) },
    "organization admin in another person's direct message": { actor: person(PEOPLE.admin), standing: standing(admin, person(PEOPLE.admin), ownDm) },
    "run API": { actor: { accountId: "api", principal: "api", trusted: false }, standing: null },
    agent: { actor: { accountId: "agent:one", principal: "agent", trusted: true }, standing: null },
    // The roles are an organization admin's: an account nothing authenticated still satisfies no rule.
    "untrusted person": { actor: person(PEOPLE.admin, { trusted: false }), standing: standing(admin, person(PEOPLE.admin, { trusted: false }), channel) },
    "admin console": { actor: { accountId: "admin-ui", principal: "admin-console", trusted: true }, standing: null },
  };
  const rules: AuthorityRule[] = ["participant", "owner-or-manager", "owner-or-manager-strict", "manager", "admin", "self", "operator"];
  const expected: Record<string, boolean[]> = {
    //                                                        participant  owner-or-manager  (strict)  manager  admin  self   operator
    "organization admin":                                     [true,       true,             true,     true,    true,  true,  false],
    "approved member who manages":                            [true,       true,             true,     true,    false, true,  false],
    "approved member who does not manage":                    [true,       false,            false,    false,   false, true,  false],
    "direct-message owner":                                   [true,       true,             false,    false,   false, true,  false],
    "owner of a direct message that names its manager rule":  [true,       true,             true,     false,   false, true,  false],
    "organization admin in another person's direct message":  [true,       false,            true,     false,   true,  true,  false],
    "run API":                                                [true,       true,             true,     true,    true,  false, false],
    agent:                                                    [false,      false,            false,    false,   false, false, false],
    "untrusted person":                                       [false,      false,            false,    false,   false, false, false],
    "admin console":                                          [true,       true,             true,     true,    true,  true,  true],
  };
  assert.deepEqual(Object.keys(actors), Object.keys(expected));
  for (const [name, { actor, standing: at }] of Object.entries(actors)) {
    assert.deepEqual(rules.map((rule) => mayChange(rule, at, actor)), expected[name], name);
  }
  // `self` is the person the setting belongs to, never somebody else.
  assert.equal(mayChange("self", standingAt(admin, person(PEOPLE.admin), channel, { userId: PEOPLE.member }), person(PEOPLE.admin)), false);
  for (const rule of rules) assert.match(authorityRefusal(rule), /\.$/);
  // In a shared conversation nobody owns it: neither owner rule names a direct message there.
  const shared = { isDM: false, type: "channel" } as never, dm = { isDM: true, type: "im" } as never;
  for (const rule of ["owner-or-manager", "owner-or-manager-strict", "owner-or-admin"] as const) {
    assert.doesNotMatch(authorityRefusal(rule, shared), /direct message/, rule);
    assert.match(authorityRefusal(rule, dm), /direct message/, rule);
  }
});

test("an account the gateway did not authenticate changes nothing, even a setting open to every participant", async () => {
  const at = session();
  const result = await layer.changeSettings({ scope: "thread", target: at, changes: effortHigh }, doorOf("command", person(PEOPLE.admin, { trusted: false })));
  assert.equal(refusalOf(result).code, "authority");
  assert.deepEqual(fx.threadRows(at.slug, "root"), {});
});

test("an actor that satisfies no rule changes nothing by submitting what is already stored", async () => {
  // A session with no pin that holds a model and an effort, in a conversation on Claude.
  const seed = setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void;
  const stored = { model: "gpt-6.1-terra", effort: "xhigh" };
  const nobodies: Record<string, SettingActor> = {
    "untrusted person": person(PEOPLE.admin, { trusted: false }),
    agent: { accountId: "agent:one", principal: "agent", trusted: true },
  };
  for (const [name, actor] of Object.entries(nobodies)) {
    const at = session();
    seed(at.slug, "root", { engine: "", ...stored });
    const before = fx.events("thread_setting_changed").length;
    // Each value equals the stored one. The harness word alone would make the writer write the
    // whole selection again, and with it drop a model that is not Claude's.
    for (const changes of [[{ key: RUNTIME_HARNESS, value: "" }], [{ key: RUNTIME_EFFORT, value: "xhigh" }], [{ key: RUNTIME_LICENSE, value: [] }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }]]) {
      for (const door of [doorOf("menu", actor), doorOf("voice", actor), doorOf("activity", actor)]) {
        const request = { scope: "thread" as const, target: at, changes };
        const refusal = refusalOf(await layer.changeSettings(request, door));
        assert.deepEqual([refusal.code, refusal.needs], ["authority", "participant"], `${name}: ${JSON.stringify(changes)}`);
        assert.equal("refusal" in await layer.prepareSettingsChange(request, door), true, name);
      }
    }
    assert.deepEqual(fx.threadRows(at.slug, "root"), stored, name);
    assert.equal(fx.events("thread_setting_changed").length, before, name);
  }
  // Somebody in the conversation asking for the same thing: the selection is written again.
  const at = session();
  seed(at.slug, "root", { engine: "", ...stored });
  const done = await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, doorOf("menu", person(PEOPLE.member)));
  assert.deepEqual(done.ok && done.changed.map(({ key, from, to }) => [key, from, to]), [[RUNTIME_MODEL, "gpt-6.1-terra", ""]]);
  assert.equal(fx.events("thread_setting_changed").at(-1)?.author, PEOPLE.member);
});

test("a writer is handed an unchanged value only from somebody who could have changed it through this door", async () => {
  const handed: { who: string; changes: string[]; unchanged: string[] }[] = [];
  const policy = fx.channelFields({ [MEMORY]: "memory" });
  const recording = fx.testService({ writers: { policy: { plan: async (input) => {
    handed.push({ who: input.door.actor.accountId, changes: input.changes.map((change) => change.definition.key), unchanged: input.unchanged.map((change) => change.definition.key) });
    return policy.plan(input);
  } } } });
  const at = await fx.channel({ memory: true });
  const same = { scope: "channel" as const, target: at, changes: [{ key: MEMORY, value: true }] };
  // A member reads Memory and may not change it; a manager may; by voice only an organization admin.
  for (const [who, door] of [[PEOPLE.member, "menu"], [PEOPLE.manager, "menu"], [PEOPLE.manager, "voice"], [PEOPLE.admin, "voice"]] as const) {
    assert.deepEqual(await recording.changeSettings(same, doorOf(door, person(who))), { ok: true, changed: [], notes: [] }, `${who} ${door}`);
  }
  assert.deepEqual(handed, [
    { who: PEOPLE.member, changes: [], unchanged: [] },
    { who: PEOPLE.manager, changes: [], unchanged: [MEMORY] },
    { who: PEOPLE.manager, changes: [], unchanged: [] },
    { who: PEOPLE.admin, changes: [], unchanged: [MEMORY] },
  ]);
  // Handed over at prepare, and judged again at the write: a manager whose grant is gone by then is refused.
  const plan = prepared(await recording.prepareSettingsChange(same, doorOf("menu", person(PEOPLE.manager))));
  await patchMeta(at.slug, { managers: [] });
  assert.deepEqual([refusalOf(await plan.commit()).code, refusalOf(await plan.commit()).needs], ["authority", "manager"]);
});

test("a setting a plan moves along with the submitted one needs its own authority and its own door rule", async () => {
  // Anybody in the conversation names its lead; naming one also lifts the lock, which only an
  // organization admin may lift and which cannot be lifted by voice at all.
  const LEAD = "test.lead", LOCK = "test.lock", NOT_BY_VOICE = "The lock is not lifted by voice.";
  const open = { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" } as const;
  const field = (name: string) => async (ctx: { meta: unknown }) => { const value = (ctx.meta as Loose | null)?.[name]; return { value: value as string | boolean, effective: value as string | boolean, inheritedFrom: null }; };
  const lead = defineSetting<string | boolean>({ key: LEAD, group: "policy", scopes: ["channel"], label: "Lead", description: "Who leads the conversation.", kind: "text", writer: "policy",
    authority: () => "participant", doors: open, read: field("lead"), parse: (raw) => String(raw) });
  const lock = defineSetting<string | boolean>({ key: LOCK, group: "policy", scopes: ["channel"], label: "Lock", description: "Whether the conversation is locked.", kind: "toggle", writer: "policy",
    authority: () => "admin", readable: () => "participant", doors: { ...open, voice: ({ to }) => (to === false ? { excluded: NOT_BY_VOICE } : "open") }, read: field("lock"), parse: (raw) => raw === true });
  const service = createSettingsService(createSettingsRegistry([lead, lock]), { writers: { policy: { plan: async ({ changes, ctx }) => {
    const named = changes.find((change) => change.definition.key === LEAD);
    const outcomes = (before: Loose, after: Loose) => [{ key: LEAD, from: before.lead, to: after.lead }, { key: LOCK, from: before.lock, to: after.lock }];
    const patch = named ? { lead: named.value, lock: false } : null;
    return { stored: [{ field: "lead", setting: LEAD, value: (ctx.meta as Loose).lead }], preview: outcomes(ctx.meta as Loose, { ...ctx.meta, ...patch }), channel: { patch: () => patch, outcomes } };
  } } } });
  const at = await fx.channel({ lead: "U0NOBODY", lock: true });
  const name = (who: string) => ({ scope: "channel" as const, target: at, changes: [{ key: LEAD, value: who }] });
  const refused = refusalOf(await service.prepareSettingsChange(name(PEOPLE.member), doorOf("menu", person(PEOPLE.member))));
  assert.deepEqual([refused.code, refused.key, refused.needs], ["authority", LOCK, "admin"]);
  const byVoice = refusalOf(await service.changeSettings(name(PEOPLE.admin), doorOf("voice", person(PEOPLE.admin))));
  assert.deepEqual([byVoice.code, byVoice.key, byVoice.text], ["door", LOCK, NOT_BY_VOICE]);
  assert.deepEqual([(await metaOf(at.slug)).lead, (await metaOf(at.slug)).lock], ["U0NOBODY", true]);
  const done = await service.changeSettings(name(PEOPLE.admin), doorOf("menu", person(PEOPLE.admin)));
  assert.deepEqual(done.ok && done.changed.map(({ key, from, to }) => [key, from, to]), [[LEAD, "U0NOBODY", PEOPLE.admin], [LOCK, true, false]]);
  // Where the lock is already open the lead alone moves, and it is anybody's to name.
  assert.equal((await service.changeSettings(name(PEOPLE.member), doorOf("voice", person(PEOPLE.member)))).ok, true);
  assert.equal((await metaOf(at.slug)).lead, PEOPLE.member);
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
  // A side question waits in the interactive lane but only reads (origins.ts readsOnly): refused too.
  const notInteractive = RUN_ORIGINS.filter((origin) => !reachesSettings(origin));
  assert.ok(notInteractive.includes("side_question"));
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
  for (const origin of RUN_ORIGINS.filter(reachesSettings).filter((item) => !(DELEGATED_ORIGINS as readonly Origin[]).includes(item))) {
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

  const card: DoorRule = { card: "manage", needs: "manager", why: "card" }, shut: DoorRule = { excluded: "no" };
  assert.equal(stricterDoorRule("open", shut), shut);
  assert.equal(stricterDoorRule("open", card), card);
  assert.deepEqual(stricterDoorRule({ stricter: "manager", why: "a" }, { stricter: "admin", why: "b" }), { stricter: "admin", why: "b" });
  assert.equal(stricterDoorRule(shut, card), shut);
  // Across kinds the kind that remains takes the stricter authority of the two: a card never
  // lowers what the other rule demands.
  for (const [a, b] of [[card, { stricter: "admin", why: "voice" }], [{ stricter: "admin", why: "voice" }, card]] as [DoorRule, DoorRule][]) {
    assert.deepEqual(stricterDoorRule(a, b), { card: "manage", needs: "admin", why: "card" });
  }
  assert.equal(stricterDoorRule(card, { stricter: "owner-or-manager", why: "voice" }), card);
  // Two cards: the more demanding one, and an organization admin's card whenever either asks for one.
  assert.deepEqual(stricterDoorRule(card, { card: "admin", needs: "participant", why: "admins approve" }), { card: "admin", needs: "manager", why: "card" });
  assert.deepEqual(stricterDoorRule(card, { card: "admin", needs: "admin", why: "admins approve" }), { card: "admin", needs: "admin", why: "admins approve" });
});

test("a delegated origin: a card through a tool never lowers the authority the voice entry demands", async () => {
  // Retention: a manager's card through a tool, an organization admin's by voice.
  const RETENTION = "test.retention", CARD = "Changing retention through a tool needs a manager's approval.", VOICE = "By voice only an organization admin changes retention.";
  const retention = defineSetting<string>({
    key: RETENTION, group: "policy", scopes: ["channel"], label: "Retention", description: "How long the conversation keeps its files.", kind: "choice", writer: "policy",
    authority: () => "manager",
    readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: { stricter: "admin", why: VOICE }, tool: { card: "manage", needs: "manager", why: CARD } },
    read: async (ctx) => { const value = String((ctx.meta as Loose | null)?.retention || "short"); return { value, effective: value, inheritedFrom: null }; },
    parse: (raw) => String(raw),
  });
  const service = createSettingsService(createSettingsRegistry([retention]), { writers: { policy: fx.channelFields({ [RETENTION]: "retention" }) } });
  const at = await fx.channel({ retention: "short" });
  const request = { scope: "channel" as const, target: at, changes: [{ key: RETENTION, value: "long" }] };
  const tool = (who: string, origin: Origin, extra = {}) => doorOf("tool", person(who, { origin }), extra);
  for (const origin of DELEGATED_ORIGINS as readonly Origin[]) {
    await patchMeta(at.slug, { retention: "short" });
    assert.deepEqual(await service.doorRuleFor(RETENTION, "channel", at, tool(PEOPLE.manager, origin), { value: "long" }), { card: "manage", needs: "admin", why: CARD }, origin);
    assert.deepEqual([refusalOf(await service.changeSettings(request, tool(PEOPLE.manager, origin))).code, refusalOf(await service.changeSettings(request, tool(PEOPLE.manager, origin))).needs], ["card", "admin"], origin);
    // The card was clicked: by a manager it is still not what the voice entry demands.
    const clicked = refusalOf(await service.changeSettings(request, tool(PEOPLE.manager, origin, { cardApproved: true })));
    assert.deepEqual([clicked.code, clicked.needs], ["authority", "admin"], origin);
    assert.equal((await metaOf(at.slug)).retention, "short", origin);
    assert.equal((await service.changeSettings(request, tool(PEOPLE.admin, origin, { cardApproved: true }))).ok, true, origin);
    assert.equal((await metaOf(at.slug)).retention, "long", origin);
  }
  // In a turn the manager started themselves the tool entry stands alone: their own click is enough.
  await patchMeta(at.slug, { retention: "short" });
  assert.deepEqual(await service.doorRuleFor(RETENTION, "channel", at, tool(PEOPLE.manager, "slack_foreground"), { value: "long" }), { card: "manage", needs: "manager", why: CARD });
  assert.equal((await service.changeSettings(request, tool(PEOPLE.manager, "slack_foreground", { cardApproved: true }))).ok, true);
});

// ── A setting kept outside the record ───────────────────────────────────────────────────────
test("an external writer: authority judged again and handed to the control, its errors worded by status, no record write", async () => {
  // A switch whose value lives in a fake host service, changed by whoever manages the conversation.
  const LAMP = "test.lamp";
  const host = { on: false, calls: [] as { to: boolean; source: string; before: boolean; after: boolean }[], error: null as Error | null, revokeInside: null as (() => Promise<void>) | null };
  const lamp = defineSetting<boolean>({
    key: LAMP, group: "vpn", scopes: ["channel"], label: "Lamp", description: "A lamp kept outside the record.", kind: "toggle", writer: "vpn",
    authority: () => "owner-or-manager",
    readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: "Not by voice." }, tool: "open" },
    read: async () => ({ value: host.on, effective: host.on, inheritedFrom: null }),
    parse: (raw) => raw === true || raw === "on",
  });
  const external: SettingWriter = { plan: async ({ changes, door }) => ({
    stored: [], comparesStored: false,
    preview: changes.map((change) => ({ key: LAMP, from: change.from, to: change.value })),
    external: {
      failed: "Lamp control failed.",
      async apply({ authorize }) {
        if (!changes.length) return [];
        const before = await authorize();
        await host.revokeInside?.();
        const after = await authorize();
        host.calls.push({ to: changes[0].value === true, source: door.source, before, after });
        if (host.error) throw host.error;
        if (!before || !after) throw Object.assign(new Error("Your permission to switch the lamp has changed."), { statusCode: 403 });
        const from = host.on;
        host.on = changes[0].value === true;
        return [{ key: LAMP, from, to: host.on }];
      },
    },
  }) };
  const posted: string[] = [];
  const service = createSettingsService(createSettingsRegistry([lamp, fx.TEST_SETTINGS.find((definition) => definition.key === MEMORY)!]), {
    writers: { vpn: external, policy: fx.channelFields({ [MEMORY]: "memory" }) },
    post: async ({ text }) => { posted.push(text); },
  });
  const at = await fx.channel({ memory: false });
  const before = fx.events("channel_meta_changed").length;
  const change = (value: unknown, who: string = PEOPLE.manager, extra = {}) => service.changeSettings({ scope: "channel", target: at, changes: [{ key: LAMP, value }] }, doorOf("command", person(who), { source: "test-source", announce: true, ...extra }));

  const stored = await change(true);
  assert.ok(stored.ok);
  assert.deepEqual(stored.changed.map(({ key, from, to, effective }) => ({ key, from, to, effective })), [{ key: LAMP, from: false, to: true, effective: true }]);
  assert.deepEqual(host.calls, [{ to: true, source: "test-source", before: true, after: true }]);
  assert.deepEqual(posted, ["Settings changed for this conversation: Lamp is now on."]);
  // The control writes its own audit events: no record row.
  assert.equal(fx.events("channel_meta_changed").length, before);
  // A value it already has: nothing applied, nothing said.
  host.calls.length = 0; posted.length = 0;
  const same = await change(true);
  assert.deepEqual([same.ok, same.ok && same.changed.length, host.calls.length, posted.length], [true, 0, 0, 0]);
  // A member is refused before the control is asked.
  assert.equal(refusalOf(await change(false, PEOPLE.member)).code, "authority");
  assert.equal(host.calls.length, 0);

  // Prepared by a manager, who is no longer one when it is made: refused at the commit, the control never asked.
  const plan = prepared(await service.prepareSettingsChange({ scope: "channel", target: at, changes: [{ key: LAMP, value: false }] }, doorOf("menu", person(PEOPLE.manager))));
  assert.equal(plan.channelPatch({ ...(await metaOf(at.slug)) } as never), null, "nothing to fold into a door's own write");
  await patchMeta(at.slug, { managers: [] });
  assert.equal(refusalOf(await plan.commit()).code, "authority");
  assert.equal(host.calls.length, 0);
  // Revoked while the control waits for its lock: its second check sees false.
  await patchMeta(at.slug, { managers: [PEOPLE.manager] });
  host.revokeInside = async () => { await patchMeta(at.slug, { managers: [] }); };
  const revoked = refusalOf(await change(false));
  assert.deepEqual([revoked.code, revoked.text], ["authority", "Your permission to switch the lamp has changed."]);
  assert.deepEqual(host.calls.at(-1), { to: false, source: "test-source", before: true, after: false });
  assert.equal(host.on, true);
  host.revokeInside = null;
  await patchMeta(at.slug, { managers: [PEOPLE.manager] });

  // The control's errors, by status code.
  const cases: [Error, string, string][] = [
    [Object.assign(new Error("enabled must be a boolean."), { statusCode: 400 }), "invalid", "enabled must be a boolean."],
    [Object.assign(new Error("Turn it on first."), { statusCode: 409 }), "withheld", "Turn it on first."],
    [Object.assign(new Error("No."), { statusCode: 403 }), "authority", "No."],
    [Object.assign(new Error("Could not control it."), { statusCode: 503 }), "unavailable", "Could not control it."],
    [Object.assign(new Error("Channel is not registered."), { statusCode: 404 }), "unavailable", "Channel is not registered."],
    [new Error("spawn EACCES /usr/bin/secret-path"), "unavailable", "Lamp control failed."],
  ];
  for (const [error, code, text] of cases) {
    host.error = error;
    const refusal = refusalOf(await change(false));
    assert.deepEqual([refusal.code, refusal.text], [code, text], error.message);
  }
  host.error = null;

  // Never beside another setting, in either order: no door folds it into a write of its own.
  for (const changes of [[{ key: LAMP, value: false }, { key: MEMORY, value: true }], [{ key: MEMORY, value: true }, { key: LAMP, value: true }]]) {
    const mixed = refusalOf(await service.changeSettings({ scope: "channel", target: at, changes }, doorOf("menu", person(PEOPLE.admin))));
    assert.deepEqual([mixed.code, mixed.key, mixed.text], ["invalid", LAMP, "Lamp changes on its own: change it separately."]);
  }
  assert.equal((await metaOf(at.slug)).memory, false);
  assert.equal(fx.events("channel_meta_changed").length, before);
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
  assert.deepEqual(SETTINGS.inGroup("runtime").map((definition) => definition.key), [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]);
  assert.deepEqual(SETTINGS.all().filter((definition) => definition.group !== "runtime" && definition.group !== "personal").map((definition) => definition.key), [
    "posture.mode", "posture.auto", "posture.lean", "posture.network", "posture.skillSwap",
    "access.who", "access.managePolicy", "access.managers", "access.namedUsers", "access.excluded", "policy.approvedHarnesses",
    // The conversation's folders and its agent-directory profile (src/gateway/settings/workspace.ts, directory.ts).
    "workspace.workDir", "workspace.extraFolders", "workspace.driveFolder", "directory.description", "directory.examples", "directory.hidden",
    // The VPN switch, whose value lives in the host service (src/gateway/settings/vpn.ts).
    "vpn.enabled"]);
  assert.deepEqual(SETTINGS.inGroup("workspace").map((definition) => definition.writer), ["workspace", "workspace", "workspace"]);
  assert.deepEqual(SETTINGS.inGroup("directory").map((definition) => definition.writer), ["directory", "directory", "directory"]);
  assert.deepEqual(SETTINGS.inGroup("vpn").map((definition) => [definition.key, definition.writer]), [["vpn.enabled", "vpn"]]);
  // Beside them a person's own settings (src/gateway/settings/personal.ts).
  assert.equal(SETTINGS.all().filter((definition) => definition.group === "personal").length, 15);
  assert.deepEqual(SETTINGS.inGroup("runtime").length, 4);
  // The runtime commands stay declared in the command registry (src/gateway/commands.ts).
  assert.deepEqual(SETTINGS.commands().map((command) => [command.name, command.setting]), [["mode", "posture.mode"], ["auto", "posture.auto"], ["clean-mode", "posture.lean"], ["network", "posture.network"],
    ["workdir", "workspace.workDir"], ["folders", "workspace.extraFolders"], ["drive", "workspace.driveFolder"],
    ["agent-description", "directory.description"], ["agent-examples", "directory.examples"], ["agent-hidden", "directory.hidden"], ["vpn", "vpn.enabled"]]);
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

test("a refusal never says whether a guess was right: an equal value is no change only for somebody who may read it", async () => {
  // Review: only a manager changes it, and (no `readable` of its own) only a manager reads it.
  const REVIEW = "test.review";
  const review = defineSetting<string>({
    key: REVIEW, group: "policy", scopes: ["channel"], label: "Review", description: "Who reviews the conversation's work.", kind: "choice", writer: "policy",
    authority: () => "manager",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" },
    read: async (ctx) => { const value = String((ctx.meta as Loose | null)?.review || ""); return { value, effective: value, inheritedFrom: null }; },
    parse: (raw) => String(raw),
  });
  const service = createSettingsService(createSettingsRegistry([review]), { writers: { policy: fx.channelFields({ [REVIEW]: "review" }) } });
  const at = await fx.channel({ review: "peer", makeToolboxKey: "stored-secret-value-1234" });
  const guess = (key: string, value: string) => ({ scope: "channel" as const, target: at, changes: [{ key, value }] });
  const cannotRead: Record<string, SettingActor> = {
    "a member who does not manage": person(PEOPLE.member),
    "untrusted person": person(PEOPLE.admin, { trusted: false }),
    agent: { accountId: "agent:one", principal: "agent", trusted: true },
  };
  for (const [name, actor] of Object.entries(cannotRead)) {
    const door = doorOf("menu", actor);
    assert.deepEqual(await service.describeSettings(at, door), [], name);
    // The right guess and a wrong one are answered alike, by changeSettings and by prepare.
    const wrong = refusalOf(await service.changeSettings(guess(REVIEW, "lead"), door));
    assert.equal(wrong.code, "authority", name);
    assert.deepEqual(refusalOf(await service.changeSettings(guess(REVIEW, "peer"), door)), wrong, name);
    assert.deepEqual(refusalOf(await service.prepareSettingsChange(guess(REVIEW, "peer"), door)), wrong, name);
    // A secret is never compared, whoever asks.
    const wrongKey = refusalOf(await layer.changeSettings(guess(TOOLBOX_KEY, "another-secret-value-5678"), door));
    assert.equal(wrongKey.code, "authority", name);
    assert.deepEqual(refusalOf(await layer.changeSettings(guess(TOOLBOX_KEY, "stored-secret-value-1234"), door)), wrongKey, name);
    assert.deepEqual(refusalOf(await layer.prepareSettingsChange(guess(TOOLBOX_KEY, "stored-secret-value-1234"), door)), wrongKey, name);
  }
  // Somebody who may read it: the stored value is no change, and a manager may set a secret to what it already is.
  assert.deepEqual(await service.changeSettings(guess(REVIEW, "peer"), doorOf("menu", person(PEOPLE.manager))), { ok: true, changed: [], notes: [] });
  const plan = prepared(await layer.prepareSettingsChange(guess(TOOLBOX_KEY, "stored-secret-value-1234"), doorOf("menu", person(PEOPLE.manager))));
  assert.equal(plan.readBack, "Change Toolbox key from set to set.");
  assert.deepEqual((await metaOf(at.slug)).review, "peer");
});

test("nothing stored is looked at before the door's admission: a rule that depends on the direction tells a stranger nothing", async () => {
  // On the Activity page turning Memory on needs a card and turning it off does not.
  const stranger = doorOf("activity", person(PEOPLE.manager), { admission: async () => { throw new Error("You are not in this conversation."); } });
  const answers = [];
  for (const memory of [false, true]) {
    const at = await fx.channel({ memory });
    for (const value of [true, false]) {
      const request = { scope: "channel" as const, target: at, changes: [{ key: MEMORY, value }] };
      answers.push(refusalOf(await layer.changeSettings(request, stranger)), refusalOf(await layer.prepareSettingsChange(request, stranger)));
      assert.deepEqual(await layer.doorRuleFor(MEMORY, "channel", at, stranger, { value }), { excluded: "You are not in this conversation." });
    }
    assert.equal((await metaOf(at.slug)).memory, memory);
  }
  // Eight answers, all the door's own refusal: none of them a card, none saying nothing would change.
  assert.equal(answers.length, 8);
  for (const answer of answers) assert.deepEqual(answer, { code: "authority", key: MEMORY, text: "You are not in this conversation.", detail: { kind: "worded", text: "You are not in this conversation." } });
  // What is known without the stored values still shuts the door first.
  const excluded = refusalOf(await layer.changeSettings({ scope: "channel", target: await fx.channel(), changes: [{ key: PROFILE, value: "careful" }] }, stranger));
  assert.deepEqual([excluded.code, excluded.text], ["door", fx.NOT_ON_ACTIVITY]);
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
    // Removing it is a change too: refused there unless the definition declares removableOnShared.
    for (const value of ["", null]) {
      assert.equal(refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: TOOLBOX_KEY, value }] }, shared)).code, "door", `${door} ${value}`);
      assert.ok("excluded" in (await layer.doorRuleFor(TOOLBOX_KEY, "channel", at, shared, { value }) as { excluded: string }), `${door} ${value}`);
    }
  }
  assert.equal((await metaOf(at.slug)).makeToolboxKey, OLD_SECRET);
  // The one secret that declares it: the personal Composio account.
  assert.deepEqual(SETTINGS.all().filter((definition) => definition.removableOnShared).map((definition) => definition.key), ["personal.composioToken"]);
  assert.throws(() => createSettingsRegistry([{ ...SETTINGS.get(RUNTIME_EFFORT)!, removableOnShared: true }]), /removableOnShared is for a secret only/);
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
  // The door's own admission comes before any of it. A list has no place for a refusal: it is
  // thrown, as the refusal a change through that door gets.
  const shut = doorOf("menu", person(PEOPLE.admin), { admission: async () => { throw new Error("You are not in this conversation."); } });
  const refused = (key: string) => (error: unknown) => {
    assert.ok(error instanceof SettingsReadRefused);
    assert.deepEqual([error.message, error.refusal], ["You are not in this conversation.", { code: "authority", key, text: "You are not in this conversation.", detail: { kind: "worded", text: "You are not in this conversation." } }]);
    return true;
  };
  await assert.rejects(layer.describeSettings(at, shut), refused(""));
  await assert.rejects(layer.settingOptions(PROFILE, "channel", at, shut), refused(PROFILE));
  assert.deepEqual(refusalOf(await layer.changeSettings({ scope: "channel", target: at, changes: [{ key: PROFILE, value: "standard" }] }, shut)), { code: "authority", key: PROFILE, text: "You are not in this conversation.", detail: { kind: "worded", text: "You are not in this conversation." } });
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
  assert.deepEqual(fx.events("user_setting_changed").at(-1), { event: "user_setting_changed", channel: "", author: PEOPLE.member, slug: "", data: { setting: REPLY_MENTIONS, via: "voice", source: "test-voice" } });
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

test("channel scope: a rule that depends on the direction is judged at the write on the record being replaced", async () => {
  // Mode: a manager changes it, but only an organization admin moves a conversation into or out of `admin`.
  const MODE = "test.mode";
  const mode = defineSetting<string>({
    key: MODE, group: "posture", scopes: ["channel"], label: "Mode", description: "What the conversation may do.", kind: "choice", writer: "posture",
    authority: (_scope, { from, to }) => (from === "admin" || to === "admin" ? "admin" : "manager"),
    readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" },
    read: async (ctx) => { const value = String((ctx.meta as Loose | null)?.mode || "worker"); return { value, effective: value, inheritedFrom: null }; },
    parse: (raw) => String(raw),
  });
  const service = createSettingsService(createSettingsRegistry([mode]), { writers: { posture: fx.channelFields({ [MODE]: "mode" }) } });
  const manager = doorOf("voice", person(PEOPLE.manager));
  const toRead = (at: { channelId: string; slug: string }, extra = {}) => ({ scope: "channel" as const, target: at, changes: [{ key: MODE, value: "read" }], ...extra });
  const needsAdmin = (refusal: SettingRefusal) => assert.deepEqual([refusal.code, refusal.key, refusal.needs], ["authority", MODE, "admin"]);

  // Held plans: worker → read, a manager's change. An organization admin then moves the conversation to `admin`.
  const held = await fx.channel({ mode: "worker" });
  const plan = prepared(await service.prepareSettingsChange(toRead(held), manager));
  // A door that compares what it showed itself, and showed nothing about the mode.
  const unguarded = prepared(await service.prepareSettingsChange(toRead(held, { expected: {} }), manager));
  const folded = prepared(await service.prepareSettingsChange(toRead(held, { expected: {} }), manager));
  assert.equal(plan.readBack, "Change Mode from worker to read.");
  await patchMeta(held.slug, { mode: "admin" });
  // Asked afresh the manager is refused: admin → read is an organization admin's change.
  needsAdmin(refusalOf(await service.changeSettings(toRead(held), manager)));
  // The plan that was held is no longer what it was planned on.
  assert.deepEqual(refusalOf(await plan.commit()).detail, { kind: "stale" });
  // And where nothing is compared, the direction it has NOW decides who may write it.
  needsAdmin(refusalOf(await unguarded.commit()));
  const stored = await metaOf(held.slug);
  assert.throws(() => folded.channelPatch(structuredClone(stored)), (error: unknown) => error instanceof SettingProblem && error.problem.code === "authority" && error.problem.needs === "admin");
  assert.equal((await metaOf(held.slug)).mode, "admin");
  // On the record it was planned on, the same fold is the manager's to make.
  assert.deepEqual(folded.channelPatch({ ...stored, mode: "worker" }), { mode: "read" });

  // The other way round stays an organization admin's change at the write too.
  const demoting = await fx.channel({ mode: "admin" });
  const byAdmin = prepared(await service.prepareSettingsChange(toRead(demoting), doorOf("voice", person(PEOPLE.admin))));
  assert.equal((await byAdmin.commit()).ok, true);
  assert.equal((await metaOf(demoting.slug)).mode, "read");
});

test("thread scope: what a write really moves is judged inside its transaction, before a row is written", async () => {
  // Pace: one row of the session (its effort row stands in). Anybody slows a session down or
  // speeds it up, but only an organization admin takes it off `max`.
  const PACE = "test.pace";
  const seed = setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void;
  const pace = defineSetting<string>({
    key: PACE, group: "posture", scopes: ["thread"], label: "Pace", description: "How fast the session works.", kind: "choice", writer: "posture",
    authority: (_scope, { from }) => (from === "max" ? "admin" : "participant"),
    readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" },
    read: async (ctx) => { const value = fx.threadRows(String(ctx.target.slug), String(ctx.target.sessionKey)).effort || ""; return { value, effective: value, inheritedFrom: null }; },
    parse: (raw) => String(raw),
  });
  // Writes its one row beside whatever the others hold, so nothing but authority stands between a held plan and the write.
  const service = createSettingsService(createSettingsRegistry([pace]), { writers: { posture: { plan: async ({ changes }) => ({
    stored: [{ field: "effort", setting: PACE, value: changes[0]?.from ?? "" }],
    preview: changes.map((change) => ({ key: PACE, from: change.from, to: change.value })),
    comparesStored: false,
    thread: { write: () => (changes.length ? { effort: String(changes[0].value) } : null), outcomes: (before, after) => [{ key: PACE, from: before.effort, to: after.effort }] },
  }) } } });
  const at = session();
  const slow = { scope: "thread" as const, target: at, changes: [{ key: PACE, value: "low" }] };
  const member = doorOf("voice", person(PEOPLE.member));
  const plan = prepared(await service.prepareSettingsChange(slow, member));
  assert.equal(plan.readBack, "Change Pace from default to low.");
  // Somebody sets the session to `max` before the plan is committed.
  seed(at.slug, "root", { engine: "", model: "", effort: "max" });
  const refusal = refusalOf(await plan.commit());
  assert.deepEqual([refusal.code, refusal.key, refusal.needs], ["authority", PACE, "admin"]);
  assert.deepEqual(fx.threadRows(at.slug, "root"), { effort: "max" });
  assert.equal(fx.events("thread_setting_changed").some((row) => row.slug === at.slug), false);
  // The same plan in an organization admin's hands is theirs to commit.
  const byAdmin = prepared(await service.prepareSettingsChange(slow, doorOf("voice", person(PEOPLE.admin))));
  assert.equal((await byAdmin.commit()).ok, true);
  assert.deepEqual(fx.threadRows(at.slug, "root"), { effort: "low" });
});

test("channel scope: a plan that was held while its values changed is refused as stale, whatever the request carried", async () => {
  const at = await fx.channel({ memory: false, profile: "standard" });
  const door = doorOf("voice", person(PEOPLE.admin));
  const request = { scope: "channel" as const, target: at, changes: [{ key: PROFILE, value: "careful" }] };
  const plan = prepared(await layer.prepareSettingsChange(request, door));
  assert.deepEqual([plan.readBack, plan.expected], ["Change Profile from standard to careful.", { profile: "standard" }]);
  // Somebody else changes the same setting before the person says yes.
  await patchMeta(at.slug, { profile: "strict" });
  const refusal = refusalOf(await plan.commit());
  assert.deepEqual([refusal.code, refusal.detail, refusal.text], ["stale", { kind: "stale" }, "The settings of this conversation changed while you were choosing. Look at them again before applying your changes."]);
  assert.equal((await metaOf(at.slug)).profile, "strict");
  // A field no plan was decided on does not make it stale.
  const again = prepared(await layer.prepareSettingsChange(request, door));
  await patchMeta(at.slug, { memory: true });
  assert.equal((await again.commit()).ok, true);
  assert.deepEqual([(await metaOf(at.slug)).profile, (await metaOf(at.slug)).memory], ["careful", true]);
});

// ── The audit row and the notice line ─────────────────────────────────────────────────────────
test("a change to a session writes exactly one `thread_setting_changed` row, naming the door and the source", async () => {
  const at = session();
  const before = fx.events("thread_setting_changed").length;
  const result = await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] },
    doorOf("voice", person(PEOPLE.member), { source: "voice-call" }));
  assert.equal(result.ok, true);
  const rows = fx.events("thread_setting_changed").slice(before);
  assert.deepEqual(rows, [{ event: "thread_setting_changed", channel: at.channelId, author: PEOPLE.member, slug: at.slug, data: { thread: "root", door: "voice", source: "voice-call", changed: [
    { key: RUNTIME_HARNESS, from: "", to: "codex" },
    { key: RUNTIME_LICENSE, from: [], to: ["codex"] },
    { key: RUNTIME_MODEL, from: "", to: "gpt-6.1-terra" },
  ] } }]);
  // The same values again change nothing: no second row.
  const again = await layer.changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, doorOf("voice", person(PEOPLE.member), { source: "voice-call" }));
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

  // A person's own setting is never said in a conversation, whatever the door asks.
  const count = posted.length;
  await setUser(PEOPLE.member, { replyMentions: false });
  const own = await announcing.changeSettings({ scope: "person", target: { channelId: channel.channelId }, changes: [{ key: REPLY_MENTIONS, value: true }] },
    doorOf("activity", person(PEOPLE.member), { announce: true }));
  assert.equal(own.ok && own.changed.length, 1);
  assert.equal(posted.length, count);
});

test("the runtime settings: the exact rule of every door at every scope", () => {
  // Who may change either scope is one rule on every door (owner decision 1: whoever the
  // conversation admits). A door differs only in the scopes it reaches: the admin page no
  // session, a gateway tool no conversation default (owner decision 6: the thread the agent works in).
  assert.equal(RUNTIME_TOOL_THREAD_ONLY, "Through this tool only the thread the agent works in is changed. A conversation's default is changed by a person: in chat (/model, /license or /effort with the word channel), in the conversation's settings, on the Activity page or in a voice call.");
  const expected: Record<string, Record<string, unknown>> = {
    thread: { command: "open", menu: "open", activity: "open", admin: { excluded: "the admin dashboard changes what a conversation runs on, not one session" }, voice: "open", tool: "open" },
    channel: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: { excluded: RUNTIME_TOOL_THREAD_ONLY } },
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

test("Clean shows locked to a direct message's owner who is no organization admin, keeping its value; Auto stays theirs", async () => {
  const { describeSettings } = await import("../src/gateway/settings/service.ts");
  const dm = await fx.directMessage(PEOPLE.owner);
  await patchMeta(dm.slug, { template: "custom", cleanMode: true, autoMode: false });
  const views = async (actor: string, door: "menu" | "activity" | "command") =>
    Object.fromEntries((await describeSettings(dm, doorOf(door, person(actor)), { scope: "channel", group: "posture" })).map((view) => [view.key, view]));
  for (const door of ["menu", "activity", "command"] as const) {
    const owner = await views(PEOPLE.owner, door);
    assert.deepEqual([owner["posture.lean"].value, owner["posture.lean"].editable, owner["posture.lean"].reason], [true, false, "Only organization admins can change that."], door);
    assert.equal(owner["posture.auto"].editable, true, door);
    const admin = await views(PEOPLE.admin, door);
    assert.equal(admin["posture.lean"].editable, true, door);
  }
  assert.equal((await metaOf(dm.slug)).cleanMode, true);
});
