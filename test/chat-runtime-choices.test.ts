// The Teams and Google Chat settings card's runtime rows list the settings layer's choices. The
// Harness, License, Model and Effort rows of the conversation's defaults and of the session
// (src/platforms/conversation-settings/general.ts, shared by both chat systems) list exactly what
// settingOptions lists for runtime.harness, runtime.license, runtime.model and runtime.effort, for
// the same conversation, person, door (./settings-door.ts settingsDoor) and draft
// (src/gateway/settings/service.ts). Nothing on the card decides a list of its own.
//
// The /model menus too: the Teams model card (src/platforms/msteams/controls.js) and each step of
// the Google Chat /model dialog (src/platforms/googlechat/model-dialog.ts) list exactly what
// settingOptions lists on the door each one's save goes through, under the picks made so far.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { createLicense } = await load("../src/config/engine-licenses.js");
const { licenseLoginHome } = await load("../src/engines/license-state.js");
const { effortsForModel, modelsForEngine } = await load("../src/engines/registry.js");
const { effectiveMeta } = await load("../src/gateway/effective-meta.js");
const { settingOptions } = await load("../src/gateway/settings/service.ts");
const { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await load("../src/gateway/settings/runtime.ts");
const { renderGeneral, handleGeneral } = await load("../src/platforms/conversation-settings/general.ts");
const { settingsDoor } = await load("../src/platforms/conversation-settings/door.ts");
const { createTeamsSettingsContext } = await load("../src/platforms/msteams/settings.js");
const { createGoogleChatSettingsContext } = await load("../src/platforms/googlechat/settings.js");
const { generalRuntimeScopes } = await load("../src/platforms/conversation-settings/general.ts");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { createConversationControls } = await load("../src/platforms/conversation-controls.js");
const { createGoogleChatModelDialog } = await load("../src/platforms/googlechat/model-dialog.ts");
const { makeInbound } = await load("../src/platforms/inbound.js");

type Json = Record<string, any>;
type Choice = { title: string; value: string };
type Row = { type: string; id?: string; text?: string; value?: string; choices?: Choice[] };
type Ctx = Json & { meta: Json; state: Json; authorize(): Promise<Ctx> };
type Scope = "channel" | "thread";

const DEFAULT = "__default__";
const SESSION = "runtime-choices-session";
const ui = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text, weight: "Bolder" }),
  choice: (id: string, _label: string, value: string, choices: { label: string; value: string }[]) => ({ type: "Input.ChoiceSet", id, value, choices: choices.map((item) => ({ title: item.label, value: item.value })) }),
  execute: (title: string, verb: string, data = {}) => ({ type: "Action.Execute", title, verb, data }),
  buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
};
const PLATFORMS = ["teams", "googlechat"] as const;
type Platform = typeof PLATFORMS[number];

const jwt = (): string => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signIn(id: string): void {
  mkdirSync(licenseLoginHome(id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
}
const reset = (): void => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true });

let counter = 0;
/** A stored conversation whose card is opened from a session by an organization admin of the chat system. */
async function conversation(platform: Platform, meta: Json = {}) {
  const n = ++counter;
  const viewer = platform === "teams" ? `29:runtime-${n}` : `runtime-${n}@example.com`;
  const channelId = platform === "teams" ? `msteams:19:runtime-${n}@thread.v2` : `gchat:spaces/runtime-${n}`;
  const kind = platform === "teams" ? "msteams" : "googlechat";
  const entry = await store.upsertChannelEntry(channelId, { name: `runtime ${n}`, platform: kind, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId, platform: kind, isDM: false, template: "custom", access: "approved", engine: "claude", model: "", effort: "", ...meta });
  await store.setUser(viewer, { approved: true, isAdmin: true });
  const members = [{ id: viewer, name: "Viewer", email: viewer }];
  const authorize = async () => ({ entry, meta: await store.getChannelMeta(entry.slug), members });
  const connector = platform === "teams" ? { botId: "28:bot", api: { listMembers: async () => members } } : { botUserId: "users/bot", api: { listMembers: async () => members } };
  const state = async (extra: Json = {}): Promise<Json> => ({ message: { userId: viewer, conversationId: channelId }, entry, meta: await store.getChannelMeta(entry.slug), sessionKey: SESSION, ...extra });
  const context = async (extra: Json = {}): Promise<Ctx> => {
    const ctx = platform === "teams" ? createTeamsSettingsContext(await state(extra), { connector, authorize, batch: true }) : createGoogleChatSettingsContext(await state(extra), { connector, authorize });
    await ctx.authorize();
    return ctx;
  };
  return { channelId, entry, context, state, connector, authorize };
}

/** The card's General page as the chat system draws it: the runtime rows by input id. */
async function card(platform: Platform, ctx: Ctx): Promise<{ rows: Record<string, Row>; body: Row[] }> {
  const { body } = await renderGeneral(ctx, ui, platform === "teams" ? { batch: true } : { part: "agent" }) as { body: Row[] };
  return { body, rows: Object.fromEntries(body.filter((row) => row.id && /^(channel|thread)_/.test(row.id)).map((row) => [row.id!, row])) };
}
// What a row offers: its choices but the Default entry (the level above, not a value of the list).
const offered = (row: Row | undefined): string[] => (row?.choices || []).map((item) => item.value).filter((value) => value !== DEFAULT);

/** The settings layer's own list, asked through the door the card writes through, for the same target. */
async function core(ctx: Ctx, key: string, scope: Scope, draft: Json = {}): Promise<string[]> {
  const conversationTarget = { channelId: ctx.channelId, slug: ctx.entry.slug };
  const target = scope === "thread" ? { ...conversationTarget, sessionKey: SESSION, meta: effectiveMeta(ctx.meta) } : { ...conversationTarget, meta: ctx.meta };
  return ((await settingOptions(key, scope, target, settingsDoor(ctx), draft)) as { value: string }[]).map((entry) => entry.value);
}
const onLicense = (engine: string, model?: string): Json => ({ [RUNTIME_HARNESS]: engine.startsWith("codex") ? "codex" : "claude", [RUNTIME_LICENSE]: [engine], ...(model === undefined ? {} : { [RUNTIME_MODEL]: model }) });

/** Two Codex models whose effort lists differ: the second takes fewer. */
function narrowing(): { wide: string; narrow: string } {
  const models = (modelsForEngine("codex") as { value: string }[]).map((entry) => entry.value);
  const efforts = (model: string): string[] => [...effortsForModel("codex", model)];
  for (const wide of models) for (const narrow of models) {
    if (efforts(narrow).length < efforts(wide).length && efforts(narrow).every((value) => efforts(wide).includes(value))) return { wide, narrow };
  }
  throw new Error("the catalog holds no two Codex models with different effort lists");
}

for (const platform of PLATFORMS) {
  test(`${platform}: an approved-harness lock leaves the conversation's and the session's Harness rows the layer's one harness`, async () => {
    reset();
    const c = await conversation(platform, { engine: "codex", approvedEngines: ["harness:codex"] });
    const ctx = await c.context();
    const { rows } = await card(platform, ctx);
    for (const scope of ["channel", "thread"] as const) {
      const listed = await core(ctx, RUNTIME_HARNESS, scope);
      assert.deepEqual(listed, ["codex"], `${scope}: the lock leaves one harness`);
      assert.deepEqual(offered(rows[`${scope}_engine`]), listed, scope);
    }
  });

  test(`${platform}: a harness with one usable license has no license step, and the model rows list the layer's models`, async () => {
    reset();
    const c = await conversation(platform, { engine: "codex" });
    const ctx = await c.context();
    assert.deepEqual(await core(ctx, RUNTIME_LICENSE, "channel", onLicense("codex")), [], "the layer lists no license");
    const { rows, body } = await card(platform, ctx);
    assert.equal(rows.channel_license, undefined);
    assert.equal(rows.channel_also, undefined);
    assert.deepEqual(offered(rows.channel_model), await core(ctx, RUNTIME_MODEL, "channel", onLicense("codex")));
    assert.deepEqual(offered(rows.thread_model), await core(ctx, RUNTIME_MODEL, "thread", onLicense("codex")));
    const loads = body.filter((row) => row.type === "ActionSet").flatMap((row) => (row as Json).actions).filter((action: Json) => action.verb === "settings.runtime.models");
    assert.ok(loads.length && loads.every((action: Json) => action.title === "Load models"), "no license step anywhere: Load models");
  });

  test(`${platform}: the license step is the layer's license list, never a license limited to another conversation`, async () => {
    reset();
    const work = createLicense({ kind: "codex-login", label: "Work seat", type: "business" }) as Json;
    const second = createLicense({ kind: "codex-login", label: "Second seat", type: "business" }) as Json;
    const elsewhere = createLicense({ kind: "codex-login", label: "Elsewhere seat", type: "business", channelId: "msteams:19:somewhere-else@thread.v2" }) as Json;
    for (const license of [work, second, elsewhere]) signIn(license.id);
    try {
      const c = await conversation(platform, { engine: work.id, licensePool: [second.id] });
      const ctx = await c.context();
      const listed = await core(ctx, RUNTIME_LICENSE, "channel", onLicense(work.id));
      assert.deepEqual(listed, ["any", "codex", work.id, second.id]);
      const { rows } = await card(platform, ctx);
      assert.deepEqual(offered(rows.channel_license), listed);
      assert.equal(rows.channel_license.value, work.id, "the stored license is what the step holds");
      assert.deepEqual(offered(rows.channel_also), ["codex", second.id], "the further licenses: the listed ones but the selected");
      assert.equal(rows.channel_also.value, second.id);
      assert.doesNotMatch(JSON.stringify(rows), /Elsewhere seat/);

      // A typed license choice reads the same list: a license limited elsewhere is not one of them.
      await assert.rejects(handleGeneral("settings.runtime", { scope: "channel", field: "license", channel_license: "Elsewhere seat" }, await c.context(), ui), /No license here is called/);
      await handleGeneral("settings.runtime", { scope: "channel", field: "license", channel_license: "Second seat" }, await c.context(), ui);
      assert.equal((await store.getChannelMeta(c.entry.slug)).engine, second.id);
    } finally { reset(); }
  });

  test(`${platform}: the effort rows list the layer's efforts for the model shown, and a loaded model change narrows them`, async () => {
    reset();
    const { wide, narrow } = narrowing();
    const c = await conversation(platform, { engine: "codex", model: wide });
    const ctx = await c.context();
    const wideListed = await core(ctx, RUNTIME_EFFORT, "channel", onLicense("codex", wide));
    let { rows } = await card(platform, ctx);
    assert.deepEqual(offered(rows.channel_effort), wideListed);
    // The session has no model of its own: it is offered the efforts of the model it follows.
    assert.deepEqual(offered(rows.thread_effort), await core(ctx, RUNTIME_EFFORT, "thread", onLicense("codex", "")));
    assert.deepEqual(offered(rows.thread_effort), [...effortsForModel("codex", wide)]);

    // Choosing the narrower model and loading it (Teams and Google Chat cards send no change events).
    await handleGeneral("settings.runtime.models", { scope: "channel", channel_engine: "codex", channel_model: narrow, channel_effort: DEFAULT }, ctx, ui);
    ({ rows } = await card(platform, ctx));
    assert.equal(rows.channel_model.value, narrow, "the loaded model is drafted, nothing saved");
    assert.equal((await store.getChannelMeta(c.entry.slug)).model, wide);
    const narrowListed = await core(ctx, RUNTIME_EFFORT, "channel", onLicense("codex", narrow));
    assert.deepEqual(offered(rows.channel_effort), narrowListed);
    assert.ok(narrowListed.length < wideListed.length, "the narrower model offers fewer efforts");
  });
}

for (const platform of PLATFORMS) {
  test(`${platform}: a settings read that fails leaves the runtime rows drawn with what is stored`, async () => {
    reset();
    const c = await conversation(platform, { engine: "codex" });
    const ctx = await c.context();
    ctx.authorize = async () => { throw new Error("roster unavailable"); };
    const { rows } = await card(platform, ctx);
    assert.equal(rows.channel_engine?.value, "codex", "the stored harness is still shown");
    assert.ok(rows.channel_model, "the model row is still drawn");
  });
}

// ── The /model menus ───────────────────────────────────────────────────────────────────────────

const values = (listed: { value: string; card?: true; locked?: true }[]): string[] => listed.filter((entry) => !entry.card && !entry.locked).map((entry) => entry.value);

/**
 * A Teams /model card opened in a session by an approved member who is not an administrator, and
 * the settings layer's own list on the door its Apply writes through: the typed /model and /effort
 * commands (gateway/runtime-commands.ts), at the session's scope.
 */
async function teamsModelCard(meta: Json = {}) {
  const n = ++counter;
  const message = makeInbound({ platform: "msteams", kind: "group", conversationId: `19:model-menu-${n}@thread.v2`, messageId: "root", userId: `29:model-menu-${n}`, text: "/model", mentionsBot: true }) as Json;
  const entry = await store.upsertChannelEntry(message.conversationId, { name: `model menu ${n}`, platform: "msteams", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: message.conversationId, platform: "msteams", isDM: false, template: "custom", access: "approved", engine: "claude", model: "", effort: "", ...meta });
  await store.setUser(message.userId, { approved: true, isAdmin: false });
  const sent: Json[] = [];
  const connector = { platform: "msteams", api: { sendActivity: async () => assert.fail("the model card sends no file") },
    postCard: async (payload: Json) => { sent.push(payload); return { messageId: `card-${sent.length}` }; }, updateCard: async (payload: Json) => { sent.push(payload); } };
  const native = createTeamsControls({ connector, authorize: async () => ({ entry, meta: await store.getChannelMeta(entry.slug), userIsAdmin: false }) });
  assert.equal(await native.onCommand({ message, sessionKey: SESSION, entry, meta: await store.getChannelMeta(entry.slug), authorIsAdmin: false, reply: async (text: string) => assert.fail(text), controls: createConversationControls() }), true);
  const shown = (): Row[] => sent.at(-1)!.card.body;
  const input = (id: string): Row | undefined => shown().find((row) => row.id === id);
  const offered = (id: string): string[] => (input(id)?.choices || []).map((item) => item.value).filter((value) => value !== "default");
  const click = async (verb: string, data: Json) => {
    const action = [...sent.at(-1)!.card.actions, ...shown().filter((row) => row.type === "ActionSet").flatMap((row) => (row as Json).actions)].find((item: Json) => item.verb === verb);
    assert.ok(action, verb);
    return native.onInvoke({ type: "invoke", name: "adaptiveCard/action", serviceUrl: "https://smba.trafficmanager.net/teams/", from: { id: message.userId }, conversation: { id: message.rawConversationId },
      value: { action: { type: "Action.Execute", verb, data: { ...action.data, ...data } } } });
  };
  const door = { door: "command", source: "chat-command", surface: "shared", actor: { accountId: message.userId, principal: "person", trusted: true }, admission: async () => {} };
  const core = async (key: string, draft: Json = {}): Promise<string[]> =>
    values(await settingOptions(key, "thread", { channelId: message.conversationId, slug: entry.slug, sessionKey: SESSION, meta: effectiveMeta(await store.getChannelMeta(entry.slug)) }, door, draft));
  return { entry, shown, input, offered, click, core };
}

test("teams /model card: an approved-harness lock leaves the Harness the layer's one harness", async () => {
  reset();
  const card = await teamsModelCard({ engine: "codex", approvedEngines: ["harness:codex"] });
  const listed = await card.core(RUNTIME_HARNESS);
  assert.deepEqual(listed, ["codex"]);
  assert.deepEqual(card.offered("engine"), listed);
  // A harness the layer does not list is not loaded.
  const refused = await card.click("model.load", { engine: "claude", model: "default", effort: "default" }) as Json;
  assert.equal(refused.body.value.body[0].text, "Action could not be completed");
  assert.deepEqual(card.offered("engine"), listed);
});

test("teams /model card: one usable license is no license step; the models and efforts are the layer's", async () => {
  reset();
  const card = await teamsModelCard({ engine: "codex" });
  assert.deepEqual(await card.core(RUNTIME_LICENSE, { [RUNTIME_HARNESS]: "codex" }), []);
  assert.equal(card.input("license"), undefined);
  const loads = card.shown().filter((row) => row.type === "ActionSet").flatMap((row) => (row as Json).actions);
  assert.deepEqual(loads.map((action: Json) => action.title), ["Load models"]);
  assert.deepEqual(card.offered("engine"), await card.core(RUNTIME_HARNESS));
  assert.deepEqual(card.offered("model"), await card.core(RUNTIME_MODEL, onLicense("codex")));
  // The session follows the conversation's model: Default shows the efforts of that model.
  assert.deepEqual(card.offered("effort"), await card.core(RUNTIME_EFFORT, onLicense("codex", "")));
});

test("teams /model card: the license step is the layer's license list for the harness", async () => {
  reset();
  const work = createLicense({ kind: "codex-login", label: "Work seat", type: "business" }) as Json;
  const second = createLicense({ kind: "codex-login", label: "Second seat", type: "business" }) as Json;
  const elsewhere = createLicense({ kind: "codex-login", label: "Elsewhere seat", type: "business", channelId: "teams:19:somewhere-else@thread.v2" }) as Json;
  for (const license of [work, second, elsewhere]) signIn(license.id);
  try {
    const card = await teamsModelCard({ engine: work.id, licensePool: [second.id] });
    const listed = await card.core(RUNTIME_LICENSE, { [RUNTIME_HARNESS]: "codex" });
    assert.deepEqual(listed, ["any", "codex", work.id, second.id]);
    assert.deepEqual(card.offered("license"), listed);
    assert.equal(card.input("license")!.value, work.id, "the conversation's license is what the step holds");
    assert.doesNotMatch(JSON.stringify(card.shown()), /Elsewhere seat/);
    const loads = card.shown().filter((row) => row.type === "ActionSet").flatMap((row) => (row as Json).actions);
    assert.deepEqual(loads.map((action: Json) => action.title), ["Load licenses and models"]);
    assert.deepEqual(card.offered("model"), await card.core(RUNTIME_MODEL, onLicense(work.id)));
  } finally { reset(); }
});

test("teams /model card: the efforts are the layer's for the model shown, and a loaded model narrows them", async () => {
  reset();
  const { wide, narrow } = narrowing();
  const card = await teamsModelCard({ engine: "codex", model: wide });
  assert.deepEqual(card.offered("effort"), await card.core(RUNTIME_EFFORT, onLicense("codex", "")));
  assert.deepEqual(card.offered("effort"), [...effortsForModel("codex", wide)], "Default: the conversation's model");
  await card.click("model.load", { engine: "codex", model: narrow, effort: "default" });
  assert.equal(card.input("model")!.value, narrow, "the loaded model is drafted, nothing saved");
  assert.equal((await store.getChannelMeta(card.entry.slug)).model, wide);
  const listed = await card.core(RUNTIME_EFFORT, onLicense("codex", narrow));
  assert.deepEqual(card.offered("effort"), listed);
  assert.ok(listed.length < effortsForModel("codex", wide).length, "the narrower model offers fewer efforts");
});

/**
 * A Google Chat /model dialog opened in a session by an organization admin, and the settings
 * layer's own list on the door its save goes through (the General settings' door, with the
 * dialog's source), at the session's scope.
 */
async function chatModelDialog(meta: Json = {}) {
  const c = await conversation("googlechat", meta);
  const view = createGoogleChatModelDialog({ connector: c.connector, authorize: c.authorize, runtimeScopes: generalRuntimeScopes, handleGeneral });
  const state = await c.state({ dialog: true });
  const buttons = (card: Json, action: string, key: string): string[] => card.sections.flatMap((section: Json) => section.widgets)
    .flatMap((widget: Json) => widget.buttonList?.buttons || []).map((button: Json) => button.onClick.action)
    .filter((clicked: Json) => clicked.function === action).map((clicked: Json) => JSON.parse(clicked.parameters.find((item: Json) => item.key === key).value));
  return {
    open: () => view.open(state, "dialog") as Promise<Json>,
    act: (action: string, data: Json) => view.handle(action, data, state, "dialog") as Promise<Json>,
    // What a step offers: its buttons but the default one (the level above, not a value of the list).
    harnesses: (card: Json) => buttons(card, "model.harness", "harness"),
    models: (card: Json) => buttons(card, "model.pick", "model").filter(Boolean),
    efforts: (card: Json) => buttons(card, "model.effort", "effort").filter(Boolean),
    core: async (key: string, draft: Json = {}): Promise<string[]> => core(await c.context({ dialog: true }), key, "thread", draft),
  };
}

test("googlechat /model dialog: the harness row is the layer's harnesses, and a lock leaves no row to choose from", async () => {
  reset();
  const open = await chatModelDialog({ engine: "codex" });
  const listed = await open.core(RUNTIME_HARNESS);
  assert.deepEqual(listed, ["claude", "codex"]);
  assert.deepEqual(open.harnesses(await open.open()), listed);

  const locked = await chatModelDialog({ engine: "codex", approvedEngines: ["harness:codex"] });
  assert.deepEqual(await locked.core(RUNTIME_HARNESS), ["codex"]);
  const card = await locked.open();
  assert.deepEqual(locked.harnesses(card), [], "one harness: no row");
  assert.deepEqual(locked.models(card), await locked.core(RUNTIME_MODEL, onLicense("codex")));
  await assert.rejects(locked.act("model.harness", { harness: "claude" }), /not available/);
});

test("googlechat /model dialog: the model step lists the layer's models of the harness's license", async () => {
  reset();
  const dialog = await chatModelDialog({ engine: "claude" });
  assert.deepEqual(dialog.models(await dialog.open()), await dialog.core(RUNTIME_MODEL, onLicense("claude")));
  // Choosing the other harness lists its license's models.
  assert.deepEqual(dialog.models(await dialog.act("model.harness", { harness: "codex" })), await dialog.core(RUNTIME_MODEL, onLicense("codex")));
  await assert.rejects(dialog.act("model.pick", { model: "no-such-model" }), /Choose a model from the list/);
});

test("googlechat /model dialog: the effort step lists the layer's efforts for the model picked", async () => {
  reset();
  const { wide, narrow } = narrowing();
  const dialog = await chatModelDialog({ engine: "codex" });
  await dialog.open();
  const wideListed = await dialog.core(RUNTIME_EFFORT, onLicense("codex", wide));
  assert.deepEqual(dialog.efforts(await dialog.act("model.pick", { model: wide })), wideListed);
  await dialog.act("model.back", { step: "model" });
  const narrowListed = await dialog.core(RUNTIME_EFFORT, onLicense("codex", narrow));
  assert.deepEqual(dialog.efforts(await dialog.act("model.pick", { model: narrow })), narrowListed);
  assert.ok(narrowListed.length < wideListed.length, "the narrower model offers fewer efforts");
  const refused = wideListed.find((value) => !narrowListed.includes(value))!;
  await assert.rejects(dialog.act("model.effort", { effort: refused }), /Choose an effort from the list/);
  // Default model: the efforts of the model the session then follows.
  await dialog.act("model.back", { step: "model" });
  assert.deepEqual(dialog.efforts(await dialog.act("model.pick", { model: "" })), await dialog.core(RUNTIME_EFFORT, onLicense("codex", "")));
});
