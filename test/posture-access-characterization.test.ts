// Characterization of a conversation's posture writers as they were before the settings layer
// took them over: what each existing writer stores for each input, on every one of the eight
// combinations of the stored mode flags (adminMode, allowBash, autoMode), and who may switch a
// conversation into Admin mode on each door. Later changes that move a writer onto the layer
// update the expectations here in the same commit, so every behaviour change is a visible diff.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
await import("./fixtures/shipped-model-lists.ts");

const { modeSettingsPatch, channelMode } = await import("../src/gateway/modes.js");
const { accessSettingsPatch } = await import("../src/slack/access-settings.js");
const { handleGeneral } = await import("../src/platforms/conversation-settings/general.ts") as unknown as { handleGeneral(...args: unknown[]): Promise<boolean> };
const { register: registerSettings } = await import("../src/mcp/tools/settings.ts");
const { retiredCallForTest } = await import("./fixtures/retired-calls.ts");
const { ctxFromClaims } = await import("../src/mcp/gateway-server.js");
const { defaultChannelMeta, getChannelMeta, saveChannelMeta, upsertChannelEntry, setUser } = await import("../src/config/store.js");

type Meta = Record<string, unknown>;
type Flags = { adminMode: boolean; allowBash: boolean; autoMode: boolean };
const COMBINATIONS: Flags[] = [];
for (const adminMode of [false, true]) for (const allowBash of [false, true]) for (const autoMode of [false, true]) COMBINATIONS.push({ adminMode, allowBash, autoMode });
const named = (flags: Flags) => `admin=${flags.adminMode} bash=${flags.allowBash} auto=${flags.autoMode}`;
const flagsOf = (meta: Meta): Flags => ({ adminMode: Boolean(meta.adminMode), allowBash: Boolean(meta.allowBash), autoMode: Boolean(meta.autoMode) });

// ── The mode function every chat door uses (modes.js modeSettingsPatch) ──────────────────────
test("modeSettingsPatch: a mode is one canonical flag set; Read-only clears Auto; Auto on Read-only selects Worker", () => {
  const BASE: Record<string, Partial<Flags>> = { read: { adminMode: false, allowBash: false }, worker: { adminMode: false, allowBash: true }, admin: { adminMode: true, allowBash: true } };
  for (const flags of COMBINATIONS) {
    for (const mode of ["read", "worker", "admin"]) {
      const after = { ...flags, ...modeSettingsPatch(flags, { mode }, { canEnableAdmin: true }) };
      const expected = { ...flags, ...BASE[mode], ...(mode === "read" ? { autoMode: false } : {}) };
      assert.deepEqual(flagsOf(after), expected, `${named(flags)} → ${mode}`);
      assert.equal(channelMode(after), mode, `${named(flags)} → ${mode}`);
    }
    for (const autoMode of [false, true]) {
      const after = { ...flags, ...modeSettingsPatch(flags, { autoMode }, {}) };
      const wasRead = channelMode(flags) === "read";
      assert.deepEqual(flagsOf(after), { ...flags, autoMode, ...(autoMode && wasRead ? { adminMode: false, allowBash: true } : {}) }, `${named(flags)} → auto ${autoMode}`);
    }
  }
  assert.throws(() => modeSettingsPatch({}, { mode: "admin" }, {}), /Only administrators can enable Admin mode/);
});

// ── The agent's posture tools ────────────────────────────────────────────────────────────────
// Since 0.7.3 these are `change_setting` keys (posture.mode / posture.auto / posture.network /
// posture.skillSwap); the older tool names below are retired (src/mcp/tool-names.ts) and are called
// here as the calls they stand for, so the stored outcome of each old call stays pinned.
// Before the settings layer each tool wrote its one raw flag whatever the other two held, so
// `set_channel_bash(false)` left Auto on and the channel in Worker. They now write through the one
// mode function (owner decision 12): shell access IS the mode, so off is Read-only (which clears
// Auto) and on is Worker; leaving Admin mode keeps Worker when the channel had shell access or
// Auto. Entering or leaving Admin mode through the agent needs an admin's approval card: the
// applied card is the run with origin "approval" (server.js), any other run is refused.
const ADMIN = "U_CHAR_ADMIN";
await setUser(ADMIN, { name: "Characterization Admin", isAdmin: true, approved: true });
let channels = 0;
async function channelWith(flags: Meta, origin = "slack_foreground") {
  const channelId = `C_POSTURE_CHAR_${++channels}`;
  const entry = await upsertChannelEntry(channelId, { name: `posture-char-${channels}`, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name: `posture-char-${channels}`, type: "channel", isDM: false, platform: "slack" }), ...flags });
  type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
  const registered = new Map<string, Handler>();
  const ctx = ctxFromClaims({ channelId, slug: entry.slug, authorId: ADMIN, threadKey: "1700000000.000100", principalTrusted: true, engine: "claude", origin });
  registerSettings({ registerTool: (name: string, _def: unknown, handler: Handler) => registered.set(name, handler) } as never, ctx as never);
  // An older name, as the call it stands for (the gateway refuses the name itself since 0.7.3;
  // test/fixtures/retired-calls.ts keeps the old mappers), onto the settings tool.
  const tools = new Map<string, Handler>(["set_channel_admin_mode", "set_channel_bash", "set_channel_auto_mode", "set_channel_network", "set_channel_skill_swap"].map((name) => [name, async (args) => {
    const resolved = await retiredCallForTest(name, args, ctx);
    assert.ok(resolved && registered.has(resolved.tool), `${name} stands for a registered tool`);
    return registered.get(resolved!.tool)!(resolved!.args);
  }]));
  return { slug: entry.slug, tools, stored: async () => flagsOf(await getChannelMeta(entry.slug) as Meta) };
}

/** What each tool stores now, or null when it is refused (and nothing is stored). */
function expectedAfter(tool: string, enabled: boolean, flags: Flags): Flags | null {
  const mode = channelMode(flags);
  const READ = { adminMode: false, allowBash: false, autoMode: false };
  if (tool === "set_channel_admin_mode") {
    // A mode asked for by name is stored as its canonical flags (a legacy Admin record gains its shell flag).
    if (enabled) return { adminMode: true, allowBash: true, autoMode: flags.autoMode };
    // Outside Admin mode "off" asks for the mode the conversation already has (the old mapper, 0.7.3):
    // that stores nothing, but a legacy record in Worker by Auto alone settles its shell flag, as
    // naming that mode anywhere else does.
    if (mode !== "admin") return mode === "worker" ? { adminMode: false, allowBash: true, autoMode: flags.autoMode } : flags;
    return flags.allowBash || flags.autoMode ? { adminMode: false, allowBash: true, autoMode: flags.autoMode } : READ;
  }
  if (tool === "set_channel_bash") {
    if (enabled) return mode === "admin" ? flags : { adminMode: false, allowBash: true, autoMode: flags.autoMode };
    if (mode === "admin") return null; // leaving Admin mode through the agent needs the card (the gate posts it: test/mcp-control-plane-approval.test.js)
    return mode === "read" ? flags : READ;
  }
  if (enabled) return mode === "read" ? { adminMode: false, allowBash: true, autoMode: true } : { ...flags, autoMode: true };
  return { ...flags, autoMode: false };
}

test("the posture tools write one coherent mode through the settings layer", async () => {
  const cases: [string, boolean][] = [
    ["set_channel_admin_mode", true], ["set_channel_admin_mode", false],
    ["set_channel_bash", true], ["set_channel_bash", false],
    ["set_channel_auto_mode", true], ["set_channel_auto_mode", false],
  ];
  for (const flags of COMBINATIONS) {
    for (const [tool, enabled] of cases) {
      // The admin-mode tool is applied from its approval card; the others run in the turn.
      const channel = await channelWith(flags, tool === "set_channel_admin_mode" ? "approval" : "slack_foreground");
      const answer = await channel.tools.get(tool)!({ enabled });
      const expected = expectedAfter(tool, enabled, flags);
      const label = `${tool}(${enabled}) on ${named(flags)}`;
      // A call that leaves the mode and Auto as a turn reads them is answered "Nothing changed".
      const same = expected && channelMode(expected) === channelMode(flags) && expected.autoMode === flags.autoMode;
      assert.match(answer.content[0].text, !expected ? /^🚫 .*approval card.* Nothing was changed\.$/ : same ? /^(✅|Nothing changed: this conversation already has that\.$)/ : /^✅/, `${label}: ${answer.content[0].text}`);
      assert.deepEqual(await channel.stored(), expected || flags, label);
    }
  }
  // Entering Admin mode from the turn itself is refused: the gate posts the card first.
  const inTurn = await channelWith({ adminMode: false, allowBash: true, autoMode: false });
  assert.match((await inTurn.tools.get("set_channel_admin_mode")!({ enabled: true })).content[0].text, /^🚫 .*approval card/);
  // A run nobody started changes nothing.
  const scheduled = await channelWith({ adminMode: false, allowBash: true, autoMode: false }, "schedule");
  assert.match((await scheduled.tools.get("set_channel_auto_mode")!({ enabled: true })).content[0].text, /^🚫 Settings can be changed only from a turn a person started/);
  assert.deepEqual(await scheduled.stored(), { adminMode: false, allowBash: true, autoMode: false });
});

test("the network and skill-swap tools store their own switch and nothing else", async () => {
  const channel = await channelWith({ adminMode: false, allowBash: true, autoMode: true });
  await channel.tools.get("set_channel_network")!({ enabled: true });
  await channel.tools.get("set_channel_skill_swap")!({ enabled: true });
  const meta = await getChannelMeta(channel.slug) as Meta;
  assert.equal(meta.allowNetwork, true);
  assert.equal(meta.skillRuntimeSwap, true);
  assert.deepEqual(flagsOf(meta), { adminMode: false, allowBash: true, autoMode: true });
});

// ── Who may switch a conversation into Admin mode, per door ──────────────────────────────────
// Before the settings layer a channel manager changed the mode (except entering Admin), Auto,
// Clean and the network switch from Slack's form; now those are an organization admin's.
test("Slack Access form: a manager changes none of the posture; an admin changes all of it", () => {
  const manager = { authorId: "U_MANAGER", isAdminUser: false, isApprovedUser: true };
  const admin = { authorId: "U_ADMIN", isAdminUser: true, isApprovedUser: true };
  const meta = { access: "approved", manageAccess: "members", allowedUsers: [], managers: [], excludedUsers: [] };
  const form = (mode: string, extra: Meta = {}) => ({ mode, autoMode: false, cleanMode: false, allowNetwork: false, skillRuntimeSwap: false, access: "approved", manageAccess: "members", allowedUsers: [], managers: [], excludedUsers: [], ...extra });
  assert.throws(() => accessSettingsPatch(meta, form("admin"), manager), /Only administrators can enable Admin mode/);
  assert.equal(accessSettingsPatch(meta, form("admin"), admin).adminMode, true);
  assert.throws(() => accessSettingsPatch({ ...meta, adminMode: true, allowBash: true }, form("admin", { autoMode: true }), manager), /Only organization admins/);
  assert.throws(() => accessSettingsPatch(meta, form("read", { allowNetwork: true }), manager), /Only organization admins/);
  assert.equal(accessSettingsPatch(meta, form("read", { allowNetwork: true }), admin).allowNetwork, true);
});

const ui = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text }),
  choice: (id: string, label: string, value: string, choices: { value: string }[]) => ({ type: "Input.ChoiceSet", id, label, value, choices }),
  execute: (title: string, verb: string, data = {}) => ({ type: "Action.Execute", title, verb, data }),
  buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
};
// The settings layer judges who may change a setting on the conversation's stored record.
const recorded = async <T extends { meta: Meta }>(ctx: T): Promise<T> => { await saveChannelMeta(((ctx as Meta).entry as { slug: string }).slug, ctx.meta); return ctx; };
function teamsContext(meta: Meta, options: Meta = {}) {
  const ctx: Meta & { meta: Meta; patch?: unknown; authorize?: unknown } = {
    entry: { slug: `posture-char-teams-${++channels}` }, meta: { access: "approved", ...meta }, ownerId: "29:manager", channelId: "msteams:19:char@thread.tacv2",
    sessionKey: "1", userIsAdmin: false, userIsApproved: true, state: {}, connector: { api: { listMembers: async () => [] } }, ...options,
  };
  ctx.authorize = async () => ctx;
  ctx.listMembers ||= () => (ctx.connector as { api: { listMembers(): Promise<unknown[]> } }).api.listMembers();
  ctx.patch = async (updater: (current: Meta, fresh: unknown) => Meta) => { ctx.meta = { ...ctx.meta, ...updater(ctx.meta, ctx) }; return ctx.meta; };
  return ctx;
}

// Teams and Google Chat let a channel manager switch a channel into Admin mode before the settings
// layer took the card over; now only an organization admin does, on every door (owner decision 3).
test("Teams (and Google Chat, which uses the same field): only an organization admin switches a channel into Admin mode", async () => {
  await setUser("29:manager", { approved: true, isAdmin: false });
  const channel = await recorded(teamsContext({ manageAccess: "members" }));
  await assert.rejects(handleGeneral("settings.access", { field: "mode", access_mode: "admin" }, channel, ui), /Only administrators can enable Admin mode/);
  assert.equal(channel.meta.adminMode, undefined);
  const dm = await recorded(teamsContext({ isDM: true, template: "custom", dmUserId: "29:manager" }));
  await assert.rejects(handleGeneral("settings.access", { field: "mode", access_mode: "admin" }, dm, ui), /Only administrators/);
  // A DM's network switch is an organization admin's, as on every door (the card asks the settings
  // layer since it draws the switch from the layer's views); its owner is refused in those words.
  await assert.rejects(handleGeneral("settings.access", { field: "allowNetwork", access_allowNetwork: "on" }, dm, ui), /Only organization admins can change that/);
  // A template-following DM is detached: it keeps the template's values as its own.
  const templated = await recorded(teamsContext({ isDM: true, template: "user", dmUserId: "29:manager" }));
  await handleGeneral("settings.access", { field: "autoMode", access_autoMode: "on" }, templated, ui);
  assert.equal(templated.meta.template, "custom");
  assert.equal(templated.meta.autoMode, true);
});
