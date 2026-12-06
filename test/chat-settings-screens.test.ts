// The Teams and Google Chat settings card (src/platforms/msteams/settings-general.js, shared by
// both chat systems and the private browser window) draws the mode, option, approved-harness and
// access controls from the settings layer's own answer for the person it answers to
// (src/platforms/msteams/settings-door.ts describeConversationSettings → describeSettings), asked
// through the door its controls write through. The matrix of the Slack page's test
// (test/slack-settings-screens.test.ts) runs here for a Teams context and a Google Chat context,
// and every value a card offers is applied through the card's own handler, one control at a time
// and as a batch Apply, and must be accepted.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { PROFILE_FLAGS, channelMode } = await load("../src/gateway/modes.js");
const { effectiveMeta } = await load("../src/gateway/run.js");
const { SHARED_ADMIN_REFUSAL } = await load("../src/gateway/settings/authority.ts");
const { renderGeneral, handleGeneral } = await load("../src/platforms/msteams/settings-general.js");
const { createTeamsSettingsContext } = await load("../src/platforms/msteams/settings.js");
const { buildGoogleChatSettings, handleGoogleChatSettings, createGoogleChatSettingsContext } = await load("../src/platforms/googlechat/settings.js");
const { googleChatActionData } = await load("../src/platforms/googlechat/controls.js");
const { modelsForEngine } = await load("../src/engines/registry.js");

type Meta = Record<string, unknown>;
type Choice = { title: string; value: string };
type Row = { type: string; id?: string; text?: string; value?: string; choices?: Choice[]; isMultiSelect?: boolean };
type Ctx = { meta: Meta; batch?: boolean; state: Record<string, unknown>; authorize(): Promise<Ctx> };

const ui = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text, weight: "Bolder" }),
  choice: (id: string, _label: string, value: string, choices: { label: string; value: string }[]) => ({ type: "Input.ChoiceSet", id, value, choices: choices.map((item) => ({ title: item.label, value: item.value })) }),
  execute: (title: string, verb: string, data = {}) => ({ type: "Action.Execute", title, verb, data }),
  buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
};
const FLAG_FIELDS = ["autoMode", "cleanMode", "allowNetwork", "skillRuntimeSwap"];
const CHANNEL_FIELDS = ["mode", "access", "manageAccess", ...FLAG_FIELDS, "approvedEngines"];
// What a control shows, read back from the stored record the way the card reads it.
const READS: Record<string, (meta: Meta) => string> = {
  mode: (meta) => channelMode(effectiveMeta(meta)),
  access: (meta) => String(meta.access || "approved"), manageAccess: (meta) => String(meta.manageAccess || "admins"),
  ...Object.fromEntries(FLAG_FIELDS.map((field) => [field, (meta: Meta) => (effectiveMeta(meta)[field] ? "on" : "off")])),
  approvedEngines: (meta) => (Array.isArray(meta.approvedEngines) ? [...meta.approvedEngines].sort().join(",") : "all"),
};
const PLATFORMS = ["teams", "googlechat"] as const;
type Platform = typeof PLATFORMS[number];

let counter = 0;
/** A stored conversation, its viewer's roles, and a settings context of the chat system for that viewer. */
async function conversation(platform: Platform, { dm = false, admin = false, meta = {} as Meta } = {}) {
  const n = ++counter;
  const viewer = platform === "teams" ? `29:screens-${n}` : `screens-${n}@example.com`;
  const channelId = platform === "teams" ? `msteams:19:screens-${n}@thread.v2` : `gchat:spaces/screens-${n}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `screens ${n}`, platform: platform === "teams" ? "msteams" : "googlechat", type: dm ? "im" : "channel", isDM: dm });
  const record = { channelId, platform: platform === "teams" ? "msteams" : "googlechat", isDM: dm, engine: "claude", access: "approved", ...(dm ? { dmUserId: viewer, template: "custom" } : {}), ...meta };
  await store.saveChannelMeta(entry.slug, record);
  await store.setUser(viewer, { approved: true, isAdmin: admin });
  const members = [{ id: viewer, name: "Viewer", email: viewer }];
  const context = async ({ batch = false } = {}): Promise<Ctx> => {
    const state = { message: { userId: viewer, conversationId: channelId }, entry, meta: await store.getChannelMeta(entry.slug), sessionKey: "screens-session" };
    const authorize = async () => ({ entry, meta: await store.getChannelMeta(entry.slug), members });
    const connector = platform === "teams" ? { botId: "28:bot", api: { listMembers: async () => members } } : { botUserId: "users/bot", api: { listMembers: async () => members } };
    return platform === "teams" ? createTeamsSettingsContext(state, { connector, authorize, batch }) : createGoogleChatSettingsContext(state, { connector, authorize });
  };
  return { entry, viewer, initial: record, context, stored: async (): Promise<Meta> => store.getChannelMeta(entry.slug) };
}
type Conversation = Awaited<ReturnType<typeof conversation>>;

/** The card's General page for this context: the controls by field, and its text. */
async function card(ctx: Ctx, options: { batch?: boolean; part?: string } = {}) {
  await ctx.authorize();
  const { body } = await renderGeneral(ctx, ui, options) as { body: Row[] };
  const controls = Object.fromEntries(body.filter((row) => row.id?.startsWith("access_")).map((row) => [row.id!.slice("access_".length), row]));
  return { body, controls, text: body.filter((row) => row.type === "TextBlock").map((row) => row.text).join("\n") };
}
const offered = (row: Row | undefined) => (row?.choices || []).map((item) => item.value);

// Putting the record back as it was is the test's own write, past the store's Enterprise gate.
async function restore(c: Conversation) {
  testLicenseEnv();
  try { await store.saveChannelMeta(c.entry.slug, c.initial); } finally { if (enterpriseOff) testLicenseEnv({ tier: "free" }); }
}
let enterpriseOff = false;

/**
 * Every value the card offers that differs from what a control shows (for the approved-harness
 * lock: "all", and the entry of the harness the conversation runs on), applied through the card's
 * handler alone and then through a batch Apply (Teams' private window). Returns what was accepted.
 */
async function applyEveryOffer(c: Conversation) {
  const accepted: string[] = [];
  const { controls } = await card(await c.context());
  // The named lists are the card's roster, not a list of values: their own tests cover them.
  for (const [field, row] of Object.entries(controls).filter(([name]) => CHANNEL_FIELDS.includes(name))) {
    const choices = field === "approvedEngines" ? offered(row).filter((value) => value === "all" || value === "harness:claude") : offered(row);
    for (const value of choices.filter((item) => item !== row.value)) {
      for (const batch of [false, true]) {
        await restore(c);
        if (batch) {
          const ctx = await c.context({ batch: true });
          if (!ctx.batch) continue; // A Google Chat card is never a batch window.
          await card(ctx, { batch: true });
          // A batch Apply submits every input on the card: the channel runtime as shown, unchanged.
          const shown = (ctx.state.generalRendered as Record<string, Record<string, string>>).channel;
          const runtime = { channel_engine: shown.engine, channel_model: shown.model, channel_effort: shown.effort };
          await handleGeneral("settings.runtime.apply", { scope: "channel", ...runtime, [`access_${field}`]: value }, ctx, ui);
        } else {
          await handleGeneral("settings.access", { field, [`access_${field}`]: value }, await c.context(), ui);
        }
        assert.equal(READS[field](await c.stored()), value, `${field} → ${value}${batch ? " (batch)" : ""}`);
        accepted.push(`${field}:${value}${batch ? ":batch" : ""}`);
      }
    }
  }
  await restore(c);
  return accepted;
}

for (const platform of PLATFORMS) {
  test(`${platform}: a person's own direct message offers no Admin mode, no network and no Lean change`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { dm: true, meta: PROFILE_FLAGS.worker });
    const { controls, text } = await card(await c.context());
    assert.deepEqual(offered(controls.mode), ["read", "worker"]);
    assert.ok(controls.autoMode, "the owner switches Auto in their own direct message");
    for (const field of ["allowNetwork", "cleanMode", "approvedEngines"]) assert.equal(controls[field], undefined, field);
    // What the owner may not change is one line with its value and the layer's reason.
    assert.match(text, /Lean: Off — Only organization admins can change that\./);
    assert.match(text, /Allow network: Off — Only organization admins can change that\./);
    assert.match(text, /Approved harnesses \(Enterprise\): All harnesses — Only organization admins can change that\./);
    const accepted = await applyEveryOffer(c);
    assert.ok(accepted.includes("mode:read") && accepted.includes("autoMode:on"), accepted.join(" "));
    assert.ok(accepted.every((item) => /^(mode|autoMode|skillRuntimeSwap):/.test(item)), accepted.join(" "));
  });

  test(`${platform}: a direct message left in Admin mode keeps showing it to its owner, who can still leave it`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { dm: true, meta: { ...PROFILE_FLAGS.admin, profile: "admin" } });
    const { controls } = await card(await c.context());
    assert.deepEqual(offered(controls.mode), ["read", "worker", "admin"]);
    assert.equal(controls.mode.value, "admin");
    assert.ok((await applyEveryOffer(c)).includes("mode:worker"));
  });

  test(`${platform}: an approved member of a channel reads every control with the layer's reason`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { meta: { ...PROFILE_FLAGS.worker, autoMode: true, manageAccess: "admins" } });
    const { controls, text } = await card(await c.context());
    assert.deepEqual(Object.keys(controls), []);
    assert.ok(text.includes(`Mode: Worker — ${SHARED_ADMIN_REFUSAL}`), text);
    assert.ok(text.includes(`Auto: On — ${SHARED_ADMIN_REFUSAL}`), text);
    assert.match(text, /Who can use it here: Approved members — Only someone who manages this conversation can change that\./);
    assert.match(text, /Skill model swap: Off — Only someone who manages this conversation can change that\./);
    assert.match(text, /Approved harnesses \(Enterprise\): All harnesses — Only organization admins can change that\./);
    // A channel has no owner: no reason names a direct message.
    assert.doesNotMatch(text, /direct message/);
    assert.deepEqual(await applyEveryOffer(c), []);
  });

  test(`${platform}: an organization admin in a channel is offered every mode, option, policy and the harness lock`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
    const { controls } = await card(await c.context());
    assert.deepEqual(Object.keys(controls).filter((field) => CHANNEL_FIELDS.includes(field)).sort(), [...CHANNEL_FIELDS].sort());
    assert.deepEqual(offered(controls.mode), ["read", "worker", "admin"]);
    assert.deepEqual(offered(controls.access), ["approved", "admins", "none"]);
    assert.deepEqual(offered(controls.manageAccess), ["admins", "members", "custom"]);
    for (const field of FLAG_FIELDS) assert.deepEqual(offered(controls[field]), ["on", "off"], field);
    assert.equal(controls.approvedEngines.isMultiSelect, true);
    assert.ok(offered(controls.approvedEngines).includes("all") && offered(controls.approvedEngines).includes("harness:claude"));
    const accepted = await applyEveryOffer(c);
    for (const expected of ["mode:admin", "mode:read", "access:none", "manageAccess:members", "allowNetwork:on", "cleanMode:on", "skillRuntimeSwap:on", "approvedEngines:harness:claude"]) {
      assert.ok(accepted.includes(expected), `${expected} in ${accepted.join(" ")}`);
    }
    if (platform === "teams") assert.ok(accepted.includes("mode:admin:batch") && accepted.includes("approvedEngines:harness:claude:batch"));
  });

  test(`${platform}: without Enterprise skill model swap is offered only as turning it off, and the harness lock is read-only`, async () => {
    testLicenseEnv();
    const on = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, skillRuntimeSwap: true, manageAccess: "admins" } });
    const off = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
    testLicenseEnv({ tier: "free" });
    enterpriseOff = true;
    try {
      const kept = await card(await on.context());
      assert.deepEqual(offered(kept.controls.skillRuntimeSwap), ["on", "off"]);
      assert.equal(kept.controls.approvedEngines, undefined);
      assert.match(kept.text, /Approved harnesses \(Enterprise\): All harnesses — Changing a channel's approved harnesses requires an active Enterprise license\./);
      assert.ok((await applyEveryOffer(on)).includes("skillRuntimeSwap:off"), "turning it off is accepted");

      const closed = await card(await off.context());
      assert.equal(closed.controls.skillRuntimeSwap, undefined);
      assert.match(closed.text, /Skill model swap: Off — Skill-specific engine and model switching requires an active Enterprise license\./);
      assert.ok((await applyEveryOffer(off)).length > 0);
    } finally {
      enterpriseOff = false;
      testLicenseEnv();
    }
  });
}

test("a Google Chat card carries the narrowed mode list to the chat system", async () => {
  testLicenseEnv();
  const c = await conversation("googlechat", { dm: true, meta: PROFILE_FLAGS.worker });
  const ctx = await c.context();
  const built = await buildGoogleChatSettings(ctx.state, "screens-state", {
    connector: { botUserId: "users/bot", api: { listMembers: async () => [] } },
    authorize: async () => ({ entry: c.entry, meta: await c.stored(), members: [] }),
  }) as { sections: { widgets: { selectionInput?: { name: string; items: { value: string }[] } }[] }[] };
  const mode = built.sections.flatMap((section) => section.widgets).find((widget) => widget.selectionInput?.name === "access_mode");
  assert.deepEqual(mode?.selectionInput?.items.map((item) => item.value), ["read", "worker"]);
});

test("a Google Chat Apply of the harness lock reaches the card's handler through the click reader, and is stored", async () => {
  testLicenseEnv();
  const c = await conversation("googlechat", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const options = {
    connector: { botUserId: "users/bot", api: { listMembers: async () => [] } },
    authorize: async () => ({ entry: c.entry, meta: await c.stored(), members: [] }),
  };
  const state = (await c.context()).state;
  type Widget = { selectionInput?: { name: string; items: { value: string }[] }; buttonList?: { buttons: { onClick?: { action?: { function: string; parameters: { key: string; value: string }[] } } }[] } };
  const built = await buildGoogleChatSettings(state, "screens-state", options) as { sections: { widgets: Widget[] }[] };
  const widgets = built.sections.flatMap((section) => section.widgets);
  const lock = widgets.find((widget) => widget.selectionInput?.name === "access_approvedEngines");
  assert.ok(lock?.selectionInput?.items.some((item) => item.value === "harness:claude"), "the card draws the lock for an admin");
  // The lock's own Apply button, as the card carries it, with every input on the card submitted.
  const apply = widgets.flatMap((widget) => widget.buttonList?.buttons || []).map((button) => button.onClick?.action)
    .find((action) => action?.parameters.some((item) => item.key === "field" && JSON.parse(item.value) === "approvedEngines"));
  assert.ok(apply, "the lock has an Apply button");
  const event = { action: { function: apply!.function, parameters: apply!.parameters },
    formInputs: { access_approvedEngines: { stringInputs: { value: ["harness:claude"] } }, access_mode: { stringInputs: { value: ["worker"] } } } };
  const { action, data } = googleChatActionData(event);
  assert.equal(data.access_approvedEngines, "harness:claude", "the click reader keeps the ticked entries");
  await handleGoogleChatSettings(action, data, state, "screens-state", options);
  assert.deepEqual((await c.stored()).approvedEngines, ["harness:claude"]);
});

test("a harness lock submitted with nothing ticked is refused in the card's words, single and batch", async () => {
  testLicenseEnv();
  const c = await conversation("teams", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const words = /Tick at least one harness or license, or All harnesses \(no restriction\)\.$/;
  await assert.rejects(handleGeneral("settings.access", { field: "approvedEngines", access_approvedEngines: "" }, await c.context(), ui), words);
  await assert.rejects(handleGeneral("settings.access", { field: "approvedEngines" }, await c.context(), ui), words);
  const ctx = await c.context({ batch: true });
  await card(ctx, { batch: true });
  const shown = (ctx.state.generalRendered as Record<string, Record<string, string>>).channel;
  await assert.rejects(handleGeneral("settings.runtime.apply", { scope: "channel", channel_engine: shown.engine, channel_model: shown.model, channel_effort: shown.effort, access_approvedEngines: "" }, ctx, ui), words);
  assert.equal((await c.stored()).approvedEngines, undefined, "nothing stored");
});

test("a Teams batch Apply changes the channel's harness and narrows the lock to it in one save", async () => {
  testLicenseEnv();
  const c = await conversation("teams", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  // Codex chosen as the channel's harness, and the lock narrowed to Codex beside it.
  const pick = async (engine: string) => {
    const ctx = await c.context({ batch: true });
    await card(ctx, { batch: true });
    return { ctx, inputs: { scope: "channel", channel_engine: engine, channel_model: modelsForEngine(engine)[0].value, channel_effort: "__default__" } };
  };
  const codex = await pick("codex");
  await handleGeneral("settings.runtime.apply", { ...codex.inputs, access_approvedEngines: "harness:codex" }, codex.ctx, ui);
  const after = await c.stored();
  assert.equal(effectiveMeta(after).engine, "codex");
  assert.deepEqual(after.approvedEngines, ["harness:codex"]);
  // The reverse — the lock narrowed to the harness this same Apply leaves — is still refused.
  const other = await conversation("teams", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const ctx = await other.context({ batch: true });
  await card(ctx, { batch: true });
  await assert.rejects(handleGeneral("settings.runtime.apply", { ...codex.inputs, access_approvedEngines: "harness:claude" }, ctx, ui),
    /currently runs on Codex.*which that list leaves out/);
  const kept = await other.stored();
  assert.equal(effectiveMeta(kept).engine, "claude", "nothing stored");
  assert.equal(kept.approvedEngines, undefined);
});

test("the card asks the settings layer once per render, through the door its controls write through", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/platforms/msteams/settings-general.js", import.meta.url), "utf8");
  // One reader per render: the views and the runtime rows' lists (test/chat-runtime-choices.test.ts).
  const render = src.slice(src.indexOf("export async function renderGeneral("));
  assert.match(render.slice(0, 400), /const reader = conversationSettingsReader\(ctx\)/);
  assert.equal((src.match(/reader\.describe\(/g) || []).length, 1);
  // The card's own rules about who changes the mode and its options are gone.
  assert.doesNotMatch(src, /ADMIN_POSTURE|accessChoices|Admin \(full access\)', value/);
  const door = readFileSync(new URL("../src/platforms/msteams/settings-door.ts", import.meta.url), "utf8");
  assert.match(door, /export function conversationSettingsReader\([\s\S]*?admittedDoor\(ctx\)[\s\S]*?describeSettings\(/);
});
