// Characterization of the channel record as it stood BEFORE the typed field table
// (src/config/channel-settings.ts) existed: the exact defaults a new conversation gets, the exact
// audited key list and its reporting order, and the exact listing mask. The table derives all three,
// so these pins are what "derived, with no behaviour change" means. A deliberate change to a
// default, to the audit list or to the mask edits the pin in the same commit.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { defaultChannelMeta } = await load("../src/config/store.js");
const { POLICY_KEYS } = await load("../src/config/channel-audit.js");
const { maskChannelMeta } = await load("../src/web/routes/channels.js");
const { stripDeadFields } = await load("../src/config/dead-fields.js");
const { listChannelEnv } = await load("../src/config/channel-env.js");
const { channelCodexHome } = await load("../src/gateway/channel-codex-auth.js");
const { listCustomMcps } = await load("../src/gateway/custom-mcps.js");
const { listEmailAccounts } = await load("../src/gateway/email-accounts.js");

const CHANNEL_DEFAULTS = {
  channelId: "C0CHAR",
  name: "char",
  type: "channel",
  isDM: false,
  platform: "slack",
  monthlySpendingLimitUSD: null,
  access: "approved",
  manageAccess: "members",
  managers: [],
  profile: "read",
  allowedUsers: [],
  allowedMcps: [],
  allowedChannelCodexMcps: [],
  skills: [],
  skillTemplate: "",
  adminMode: false,
  allowBash: false,
  allowNetwork: false,
  autoMode: false,
  cleanMode: false,
  skillRuntimeSwap: false,
  memory: undefined,
  engine: "",
  licensePool: "",
  codexAuthSource: "gateway",
  approvedTools: [],
  workDir: "",
  extraFolders: [],
  syncDriveFolder: "",
  composioToken: "",
  makeToolboxUrl: "",
  makeToolboxKey: "",
  model: "",
  effort: "",
  template: "",
  dmUserId: "",
};

test("a new channel's defaults are exactly these fields, values and order", () => {
  const meta = defaultChannelMeta({ channelId: "C0CHAR", name: "char", type: "channel", isDM: false, platform: "slack" });
  assert.deepStrictEqual(meta, CHANNEL_DEFAULTS);
  assert.deepStrictEqual(Object.keys(meta), Object.keys(CHANNEL_DEFAULTS));
  assert.equal(Object.keys(meta).length, 36); // allowedCodexMcps retired: one list of selected connections
  // What the store writes: undefined-valued keys do not reach the row.
  assert.equal(JSON.stringify(meta), JSON.stringify(CHANNEL_DEFAULTS));
});

test("a new direct message differs only in isDM, profile and template", () => {
  const meta = defaultChannelMeta({ channelId: "D0CHAR", name: "peer", type: "im", isDM: true, platform: "msteams" });
  const expected = { ...CHANNEL_DEFAULTS, channelId: "D0CHAR", name: "peer", type: "im", isDM: true, platform: "msteams", profile: undefined, template: "user" };
  assert.deepStrictEqual(meta, expected);
  assert.deepStrictEqual(Object.keys(meta), Object.keys(CHANNEL_DEFAULTS));
});

test("missing identity falls back as before: name to the id, type to channel, platform to Slack", () => {
  const meta = defaultChannelMeta({ channelId: "C0BARE" });
  assert.deepStrictEqual(meta, { ...CHANNEL_DEFAULTS, channelId: "C0BARE", name: "C0BARE" });
  assert.equal(defaultChannelMeta({ channelId: "C1", platform: "not-a-platform" }).platform, "slack");
  assert.equal(defaultChannelMeta({ channelId: "C1", isDM: 1 }).isDM, true);
  assert.equal(defaultChannelMeta({ channelId: "C1", isDM: 1 }).template, "user");
});

test("every call returns fresh lists, never a shared default", () => {
  const a = defaultChannelMeta({ channelId: "C1" });
  const b = defaultChannelMeta({ channelId: "C2" });
  for (const key of Object.keys(a)) {
    if (Array.isArray(a[key])) assert.notEqual(a[key], b[key], `${key} must not be shared between records`);
  }
  a.allowedUsers.push("U1");
  assert.deepStrictEqual(defaultChannelMeta({ channelId: "C3" }).allowedUsers, []);
});

test("the audited policy keys and their reporting order are exactly these", () => {
  assert.deepStrictEqual([...POLICY_KEYS], [
    "profile", "adminMode", "autoMode", "allowBash", "allowNetwork", "rawNetwork", "egressRawHosts",
    "egressPrivateHosts", "cleanMode", "skillRuntimeSwap", "approvedEngines", "monthlySpendingLimitUSD",
    "engine", "licensePool", "codexAuthSource", "model", "effort", "runtime", "workDir", "extraFolders",
    "syncDriveFolder", "access", "manageAccess", "managers", "allowedUsers", "excludedUsers", "sshUsers",
    "allowedMcps", "template", "skillTemplate", "skills",
  ]);
  assert.ok(Object.isFrozen(POLICY_KEYS));
});

// The listing mask as it was written by hand in src/web/routes/channels.js, kept here verbatim as
// the oracle the table-derived mask is compared with.
function handWrittenMask(meta: Record<string, any> = {}) {
  const mask = (v: unknown) => ({ has: Boolean(v), last4: v ? String(v).slice(-4) : "" });
  const tok = mask(meta.composioToken);
  const mk = mask(meta.makeToolboxKey);
  return {
    ...stripDeadFields(meta),
    nudges: undefined,
    env: undefined,
    envVars: listChannelEnv(meta),
    codexAuthHome: channelCodexHome(meta.channelId),
    composioToken: undefined,
    hasComposioToken: tok.has,
    composioTokenLast4: tok.last4,
    makeToolboxKey: undefined,
    hasMakeToolboxKey: mk.has,
    makeToolboxKeyLast4: mk.last4,
    customMcps: listCustomMcps(meta.customMcps, "channel"),
    emailAccounts: listEmailAccounts(meta.emailAccounts, "channel"),
  };
}

const RECORDS: Record<string, any>[] = [
  {},
  { ...CHANNEL_DEFAULTS },
  { ...CHANNEL_DEFAULTS, composioToken: "comp_secret_1111", makeToolboxUrl: "https://eu1.make.com/mcp/x", makeToolboxKey: "mk_secret_2222" },
  // Stored order differs from the default order, with fields the table does not declare, a retired
  // field, the retired nudges flag and an env bag: the mask keeps what it kept and drops what it dropped.
  {
    makeToolboxKey: "k9", somethingNobodyDeclared: { nested: [1, 2] }, channelId: "C0MASK", nudges: true,
    skillsToken: "retired_token_3333", env: { PLAIN: { value: "v", provider: "local" } }, composioToken: "abc",
    composioTokenLabel: "ops@example.test", customMcps: [], emailAccounts: [], approvedEngines: ["harness:codex"],
  },
];

test("the listing mask is byte-identical to the hand-written one for today's records", () => {
  for (const record of RECORDS) {
    const before = JSON.stringify(record);
    const masked = maskChannelMeta(record);
    const oracle = handWrittenMask(record);
    assert.equal(JSON.stringify(masked), JSON.stringify(oracle));
    assert.deepStrictEqual(masked, oracle);
    assert.deepStrictEqual(Object.keys(masked), Object.keys(oracle));
    assert.equal(JSON.stringify(record), before, "the stored record is never modified by masking");
  }
  assert.equal(JSON.stringify(maskChannelMeta()), JSON.stringify(handWrittenMask()));
});

test("a masked record carries tails and flags, never a token; an undeclared field still rides along", () => {
  const masked = maskChannelMeta(RECORDS[3]);
  assert.equal(masked.composioToken, undefined);
  assert.equal(masked.hasComposioToken, true);
  assert.equal(masked.composioTokenLast4, "abc");
  assert.equal(masked.makeToolboxKey, undefined);
  assert.equal(masked.makeToolboxKeyLast4, "k9");
  assert.equal(masked.env, undefined);
  assert.equal(masked.nudges, undefined);
  assert.ok(!Object.hasOwn(masked, "skillsToken"));
  // A field no table declares still rides the listing today (CFG-2); pinned so a later move to an
  // allow-list is a visible, deliberate change.
  assert.deepStrictEqual(masked.somethingNobodyDeclared, { nested: [1, 2] });
});

// ── The Slack Settings page, page by page ───────────────────────────────────────────────────────
// Every page of the Slack Settings modal (src/slack/settings-modal/snapshot.ts settingsRootView, re-exported by src/slack/app.js) as Block Kit JSON, for
// a seeded channel and direct message, recorded before the page's helpers moved out of app.js into
// src/slack/settings-modal/ (bf-app-settings-helpers). A move must draw exactly these views; a
// deliberate change to a page regenerates the snapshot with UPDATE_SLACK_SETTINGS_VIEWS=1 and the
// diff is reviewed like code.
const SETTINGS_VIEWS = new URL("./fixtures/slack-settings-views.json", import.meta.url);
const { readFileSync, writeFileSync } = await load("node:fs");

test("every Slack Settings page draws the recorded Block Kit view for a seeded channel and direct message", async () => {
  const store = await load("../src/config/store.js");
  const { patchChannelEnv } = await load("../src/config/channel-env.js");
  const { settingsRootView } = await load("../src/slack/app.js");
  const { CHANNEL_SETTINGS_TABS } = await load("../src/slack/channel-settings.js");
  await store.setUser("U_VIEWS_ADMIN", { name: "views-admin", isAdmin: true, approved: true });
  await store.setUser("U_VIEWS_MEMBER", { name: "views-member", approved: true });
  await store.setUser("U_VIEWS_GUEST", { name: "views-guest" });
  await store.setUser("U_VIEWS_OWNER", { name: "views-owner", approved: true });

  const channel = await store.upsertChannelEntry("C0VIEWS", { name: "views", type: "channel", isDM: false });
  const env = patchChannelEnv(undefined, { set: { name: "DEPLOY_TOKEN", value: "views-secret-value-1234", exposure: "hidden" }, actor: "U_VIEWS_ADMIN", now: Date.UTC(2026, 0, 2) });
  await store.saveChannelMeta(channel.slug, {
    ...defaultChannelMeta({ channelId: "C0VIEWS", name: "views", type: "channel", isDM: false }),
    profile: "worker", allowBash: true, autoMode: true,
    managers: ["U_VIEWS_MEMBER"], allowedUsers: ["U_VIEWS_GUEST"],
    composioToken: "comp_views_secret_9999", composioTokenLabel: "ops@example.test",
    makeToolboxUrl: "https://eu1.make.com/mcp/api/v1/u/views/sse", makeToolboxKey: "mk_views_secret_8888",
    env,
  });
  const dm = await store.upsertChannelEntry("D0VIEWS", { name: "views-owner", type: "im", isDM: true });
  await store.saveChannelMeta(dm.slug, {
    ...defaultChannelMeta({ channelId: "D0VIEWS", name: "views-owner", type: "im", isDM: true }), dmUserId: "U_VIEWS_OWNER", template: "custom",
  });

  const pages: Record<string, unknown> = {};
  const draw = async (label: string, entry: { slug: string; name: string }, channelId: string, viewer: string, isAdmin: boolean, tab: string, threadTs = "") => {
    const meta = await store.getChannelMeta(entry.slug);
    const state = { channelId, slug: entry.slug, threadTs, ownerId: viewer, tab };
    pages[label] = await settingsRootView({ ...entry, channelId }, meta, state, isAdmin, { tab });
  };
  for (const tab of CHANNEL_SETTINGS_TABS) {
    // The admin's Cloud MCP picker waits on the live catalog probe; the member's page has none.
    if (tab !== "mcp") await draw(`channel/admin/${tab}`, channel, "C0VIEWS", "U_VIEWS_ADMIN", true, tab);
    await draw(`channel/member/${tab}`, channel, "C0VIEWS", "U_VIEWS_MEMBER", false, tab);
    if (tab !== "access") await draw(`dm/owner/${tab}`, dm, "D0VIEWS", "U_VIEWS_OWNER", false, tab);
  }
  await draw("channel/member/agent/thread", channel, "C0VIEWS", "U_VIEWS_MEMBER", false, "agent", "1767312000.000100");
  // A third harness: once an Antigravity license exists (and is enabled) the runtime rows list it
  // beside Claude Code and Codex. Registered the way license-adapters.js registers an added record.
  {
    const registry = await load("../src/engines/registry.js");
    const { saveSettings, getSettings } = await load("../src/config/settings.js");
    const license = "agy-api-05e771a9";
    const before = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
    const enabled = getSettings().engineEnabled;
    saveSettings({ engineEnabled: { ...(enabled || {}), claude: true, codex: true, [license]: true } });
    registry.engineRegistry.setDynamic([...before, { ...registry.adapterFor("agy"), id: license, label: "Views Gemini key",
      license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }) }]);
    try {
      await draw("channel/member/agent/three-harnesses", channel, "C0VIEWS", "U_VIEWS_MEMBER", false, "agent", "1767312000.000100");
      assert.match(JSON.stringify(pages["channel/member/agent/three-harnesses"]), /"Antigravity"/);
    } finally {
      registry.engineRegistry.setDynamic(before);
      saveSettings({ engineEnabled: enabled });
    }
  }

  if (process.env.UPDATE_SLACK_SETTINGS_VIEWS === "1") writeFileSync(SETTINGS_VIEWS, `${JSON.stringify(pages, null, 1)}\n`);
  const expected = JSON.parse(readFileSync(SETTINGS_VIEWS, "utf8"));
  assert.deepStrictEqual(Object.keys(pages), Object.keys(expected));
  for (const label of Object.keys(expected)) assert.deepStrictEqual(pages[label], expected[label], label);
});
