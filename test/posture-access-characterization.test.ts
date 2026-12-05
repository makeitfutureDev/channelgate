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
const { handleGeneral } = await import("../src/platforms/msteams/settings-general.js");
const { register: registerChannelAdmin } = await import("../src/mcp/tools/channel-admin.js");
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

// ── The agent's posture tools: each wrote its one raw flag ───────────────────────────────────
const ADMIN = "U_CHAR_ADMIN";
await setUser(ADMIN, { name: "Characterization Admin", isAdmin: true, approved: true });
let channels = 0;
async function channelWith(flags: Meta) {
  const channelId = `C_POSTURE_CHAR_${++channels}`;
  const entry = await upsertChannelEntry(channelId, { name: `posture-char-${channels}`, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name: `posture-char-${channels}`, type: "channel", isDM: false, platform: "slack" }), ...flags });
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
  const ctx = ctxFromClaims({ channelId, slug: entry.slug, authorId: ADMIN, threadKey: "1700000000.000100", principalTrusted: true, engine: "claude", origin: "slack_foreground" });
  registerChannelAdmin({ registerTool: (name: string, _def: unknown, handler: never) => tools.set(name, handler) }, ctx);
  return { slug: entry.slug, tools, stored: async () => flagsOf(await getChannelMeta(entry.slug) as Meta) };
}

test("the posture tools store one raw flag each, whatever the other two hold", async () => {
  const cases: [string, string, boolean][] = [
    ["set_channel_admin_mode", "adminMode", true], ["set_channel_admin_mode", "adminMode", false],
    ["set_channel_bash", "allowBash", true], ["set_channel_bash", "allowBash", false],
    ["set_channel_auto_mode", "autoMode", true], ["set_channel_auto_mode", "autoMode", false],
  ];
  for (const flags of COMBINATIONS) {
    for (const [tool, field, enabled] of cases) {
      const channel = await channelWith(flags);
      const answer = await channel.tools.get(tool)!({ enabled });
      assert.match(answer.content[0].text, /^✅/, `${tool}(${enabled}) on ${named(flags)}`);
      assert.deepEqual(await channel.stored(), { ...flags, [field]: enabled }, `${tool}(${enabled}) on ${named(flags)}`);
    }
  }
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
test("Slack Access form: a manager may not enter Admin mode, may keep it, an admin may enter it", () => {
  const manager = { authorId: "U_MANAGER", isAdminUser: false, isApprovedUser: true };
  const admin = { authorId: "U_ADMIN", isAdminUser: true, isApprovedUser: true };
  const meta = { access: "approved", manageAccess: "members", allowedUsers: [], managers: [], excludedUsers: [] };
  const form = (mode: string, extra: Meta = {}) => ({ mode, autoMode: false, cleanMode: false, allowNetwork: false, skillRuntimeSwap: false, access: "approved", manageAccess: "members", allowedUsers: [], managers: [], excludedUsers: [], ...extra });
  assert.throws(() => accessSettingsPatch(meta, form("admin"), manager), /Only administrators can enable Admin mode/);
  assert.equal(accessSettingsPatch(meta, form("admin"), admin).adminMode, true);
  // Keeping Admin mode is not enabling it: a manager changes Auto in an Admin channel.
  assert.equal(accessSettingsPatch({ ...meta, adminMode: true, allowBash: true }, form("admin", { autoMode: true }), manager).autoMode, true);
  // A manager changes the network switch from the form.
  assert.equal(accessSettingsPatch(meta, form("worker", { allowNetwork: true }), manager).allowNetwork, true);
});

const ui = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text }),
  choice: (id: string, label: string, value: string, choices: { value: string }[]) => ({ type: "Input.ChoiceSet", id, label, value, choices }),
  execute: (title: string, verb: string, data = {}) => ({ type: "Action.Execute", title, verb, data }),
  buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
};
function teamsContext(meta: Meta, options: Meta = {}) {
  const ctx: Meta & { meta: Meta; patch?: unknown; authorize?: unknown } = {
    entry: { slug: `posture-char-teams-${++channels}` }, meta: { access: "approved", ...meta }, ownerId: "29:manager", channelId: "msteams:19:char@thread.tacv2",
    sessionKey: "1", userIsAdmin: false, userIsApproved: true, state: {}, connector: { api: { listMembers: async () => [] } }, ...options,
  };
  ctx.authorize = async () => ctx;
  ctx.patch = async (updater: (current: Meta, fresh: unknown) => Meta) => { ctx.meta = { ...ctx.meta, ...updater(ctx.meta, ctx) }; return ctx.meta; };
  return ctx;
}

test("Teams (and Google Chat, which uses the same field): a channel manager may switch a channel into Admin mode; a DM owner may not", async () => {
  const channel = teamsContext({ manageAccess: "members" });
  await handleGeneral("settings.access", { field: "mode", access_mode: "admin" }, channel, ui);
  assert.equal(channel.meta.adminMode, true);
  const dm = teamsContext({ isDM: true, template: "custom" });
  await assert.rejects(handleGeneral("settings.access", { field: "mode", access_mode: "admin" }, dm, ui), /Only administrators/);
  // A DM's network switch belongs to its template here.
  await assert.rejects(handleGeneral("settings.access", { field: "allowNetwork", access_allowNetwork: "on" }, dm, ui), /DM template/);
  // A template-following DM is detached: it keeps the template's values as its own.
  const templated = teamsContext({ isDM: true, template: "user" });
  await handleGeneral("settings.access", { field: "autoMode", access_autoMode: "on" }, templated, ui);
  assert.equal(templated.meta.template, "custom");
  assert.equal(templated.meta.autoMode, true);
});
