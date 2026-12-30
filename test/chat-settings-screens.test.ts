// The Teams and Google Chat settings card (src/platforms/conversation-settings/general.ts, shared by
// both chat systems and the private browser window) draws the mode, option, approved-harness and
// access controls from the settings layer's own answer for the person it answers to
// (src/platforms/conversation-settings/door.ts describeConversationSettings → describeSettings), asked
// through the door its controls write through. The matrix of the Slack page's test
// (test/slack-settings-screens.test.ts) runs here for a Teams context and a Google Chat context,
// and every value a card offers is applied through the card's own handler, one control at a time
// and as a batch Apply, and must be accepted. The same holds for the conversation's configuration
// (work folder, additional folders, Drive folder, agent profile) and its VPN switch.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";

ensureTestEnv();
// The folders a card may set: inside this allowed root only.
const ROOT = realpathSync(tempDir("cg-screens-root-"));
process.env.CG_FS_ROOT = ROOT;
const folder = (...parts: string[]) => { const at = path.join(ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
// The VPN cards run in a child process with the VPN control replaced (vpnChild below): replacing
// the control the built-in setting uses needs a module mock and its own loader. No host helper runs.
const SELF = fileURLToPath(import.meta.url);
type VpnStatus = { configured: boolean; allowNetwork: boolean; missingSecrets: string[]; enabled: boolean; running: boolean; busy: boolean; state: string; message: string };
const VPN_OFF = "VPN is off.";
const VPN_CONNECTING = "VPN is connecting. The connection is not ready yet.";
const VPN_CHILD = process.env.CG_CHAT_SCREENS_VPN_CHILD === "1";
const vpnControl = VPN_CHILD ? await mockVpnControl() : null;
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { PROFILE_FLAGS, channelMode } = await load("../src/gateway/modes.js");
const { effectiveMeta } = await load("../src/gateway/run.js");
const { SHARED_ADMIN_REFUSAL } = await load("../src/gateway/settings/authority.ts");
const { renderGeneral, handleGeneral, captureGeneralDraft, generalPending } = await load("../src/platforms/conversation-settings/general.ts");
const { createTeamsSettingsContext } = await load("../src/platforms/msteams/settings.js");
const { buildGoogleChatSettings, handleGoogleChatSettings, createGoogleChatSettingsContext } = await load("../src/platforms/googlechat/settings.js");
const { googleChatActionData } = await load("../src/platforms/googlechat/controls.js");
const { modelsForEngine } = await load("../src/engines/registry.js");

type Meta = Record<string, unknown>;
type Choice = { title: string; value: string };
type Row = { type: string; id?: string; text?: string; value?: string; label?: string; choices?: Choice[]; isMultiSelect?: boolean; isMultiline?: boolean; actions?: { verb: string; title: string; data: Record<string, unknown> }[] };
type Ctx = { meta: Meta; channelId: string; batch?: boolean; state: Record<string, unknown>; authorize(): Promise<Ctx> };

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

// ── The conversation's configuration (work folder, additional folders, Drive folder, agent profile) ──
const CONFIG_FIELDS = ["workDir", "extraFolders", "driveFolder", "agentDescription", "agentExamples", "agentHidden"];
const DIRECTORY_FIELDS = ["agentDescription", "agentExamples", "agentHidden"];
/** The configuration controls of a card, by field. */
const configControls = (body: Row[]) => Object.fromEntries(body.filter((row) => row.id?.startsWith("config_")).map((row) => [row.id!.slice("config_".length), row]));
const buttons = (body: Row[], verb: string) => body.flatMap((row) => row.actions || []).filter((action) => action.verb === verb);
// Folders of their own for each conversation: two conversations given one work folder share it.
let folders = 0;
const projects = () => { const n = ++folders; return { a: folder("Projects", `a-${n}`), b: folder("Projects", `b-${n}`) }; };
const DRIVE_LINK = "https://drive.google.com/drive/folders/screensFolder123";
/** A value for every configuration control, as a person types it on the card. */
const configValues = ({ a, b }: { a: string; b: string }): Record<string, string> => ({
  workDir: a, extraFolders: `ro ${b}`, driveFolder: DRIVE_LINK,
  agentDescription: "Answers questions about the screens test project.", agentExamples: "Summarize the open issues\nDraft the release notes", agentHidden: "on",
});
/** What a configuration setting holds in a stored record. */
const STORED: Record<string, (meta: Meta) => unknown> = {
  workDir: (meta) => meta.workDir || "",
  extraFolders: (meta) => (Array.isArray(meta.extraFolders) ? meta.extraFolders.map((entry: { mode: string; path: string }) => `${entry.mode} ${entry.path}`).join("\n") : ""),
  driveFolder: (meta) => meta.syncDriveFolder || "",
  agentDescription: (meta) => (meta.agentDirectory as { description?: string } | undefined)?.description || "",
  agentExamples: (meta) => ((meta.agentDirectory as { examples?: string[] } | undefined)?.examples || []).join("\n"),
  agentHidden: (meta) => ((meta.agentDirectory as { hidden?: boolean } | undefined)?.hidden ? "on" : "off"),
};
/** Apply one configuration control through the card's own handler, on the card that drew it. */
async function applyConfig(c: Conversation, field: string, value: string, { batch = false } = {}) {
  const ctx = await c.context({ batch });
  await card(ctx, { batch });
  if (batch) {
    const shown = (ctx.state.generalRendered as Record<string, Record<string, string>>).channel;
    return handleGeneral("settings.runtime.apply", { scope: "channel", channel_engine: shown.engine, channel_model: shown.model, channel_effort: shown.effort, [`config_${field}`]: value }, ctx, ui);
  }
  return handleGeneral("settings.config", { field, [`config_${field}`]: value }, ctx, ui);
}

if (VPN_CHILD) {
  process.stdout.write(`${JSON.stringify(await vpnChild())}\n`);
  process.exit(0);
}

for (const platform of PLATFORMS) {
  test(`${platform}: a person's own direct message offers no Admin mode, no network and no Clean change`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { dm: true, meta: PROFILE_FLAGS.worker });
    const { controls, text } = await card(await c.context());
    assert.deepEqual(offered(controls.mode), ["read", "worker"]);
    assert.ok(controls.autoMode, "the owner switches Auto in their own direct message");
    for (const field of ["allowNetwork", "cleanMode", "approvedEngines"]) assert.equal(controls[field], undefined, field);
    // What the owner may not change is one line with its value and the layer's reason.
    assert.match(text, /Clean: Off — Only organization admins can change that\./);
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

for (const platform of PLATFORMS) {
  test(`${platform}: an organization admin sets the work folder, additional folders, Drive folder and agent profile from the card`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
    const { body, text } = await card(await c.context());
    const controls = configControls(body);
    assert.deepEqual(Object.keys(controls).sort(), [...CONFIG_FIELDS].sort());
    // A text whose value is one entry per line is a multiline input; the others are one line.
    for (const field of ["extraFolders", "agentExamples"]) assert.equal(controls[field].isMultiline, true, field);
    for (const field of ["workDir", "driveFolder", "agentDescription"]) assert.equal(controls[field].isMultiline, undefined, field);
    assert.deepEqual(offered(controls.agentHidden), ["on", "off"]);
    // The work folder's and the Drive folder's detail lines are drawn under them.
    assert.match(text, /Default gateway folder \(~\/ChannelGate\//);
    assert.match(text, /Drive sync/);
    // Each control saves on its own Apply, through the settings layer.
    assert.deepEqual(buttons(body, "settings.config").map((action) => action.data.field).sort(), [...CONFIG_FIELDS].sort());
    const values = configValues(projects());
    for (const field of CONFIG_FIELDS) await applyConfig(c, field, values[field]);
    const stored = await c.stored();
    for (const field of CONFIG_FIELDS) assert.equal(STORED[field](stored), values[field], field);
    // The card now shows what was saved.
    const after = configControls((await card(await c.context())).body);
    for (const field of CONFIG_FIELDS) assert.equal(after[field].value, values[field], field);
    // Applying what the card shows writes nothing and says so.
    const ctx = await c.context();
    await card(ctx);
    await handleGeneral("settings.config", { field: "workDir", config_workDir: values.workDir }, ctx, ui);
    assert.match(String(ctx.state.notice), /^Work folder is unchanged\./);
  });

  test(`${platform}: a refusal of the settings layer names the field, and nothing is saved`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
    await assert.rejects(applyConfig(c, "workDir", "/definitely/not/inside/the/root"), /^Error: Work folder: That path doesn't exist or is outside the allowed root/);
    await assert.rejects(applyConfig(c, "extraFolders", "rw relative/path"), /^Error: Additional folders: /);
    await assert.rejects(applyConfig(c, "agentExamples", Array.from({ length: 7 }, (_, index) => `example ${index}`).join("\n")), /^Error: Agent examples: Name at most 6 examples; that list has 7\.$/);
    await assert.rejects(applyConfig(c, "driveFolder", "not a drive link"), /^Error: Google Drive folder: That doesn't look like a Google Drive folder link\./);
    if (platform === "teams") {
      await assert.rejects(applyConfig(c, "workDir", "/definitely/not/inside/the/root", { batch: true }), /^Error: Work folder: That path doesn't exist or is outside the allowed root/);
    }
    const stored = await c.stored();
    for (const field of CONFIG_FIELDS) assert.equal(STORED[field](stored), field === "agentHidden" ? "off" : "", field);
    // A field this card did not draw is refused before the layer is asked.
    const ctx = await c.context();
    await assert.rejects(handleGeneral("settings.config", { field: "workDir", config_workDir: projects().a }, ctx, ui), /That setting was not on this card\. Reopen General\./);
  });

  test(`${platform}: a conversation manager edits the agent profile and reads the folders with the layer's reason`, async () => {
    testLicenseEnv();
    const own = projects(), values = configValues(own);
    const c = await conversation(platform, { meta: { ...PROFILE_FLAGS.worker, manageAccess: "members", workDir: own.a } });
    const { body, text } = await card(await c.context());
    assert.deepEqual(Object.keys(configControls(body)).sort(), [...DIRECTORY_FIELDS].sort());
    assert.ok(text.includes(`Work folder: ${own.a} — `), text);
    assert.match(text, /Additional folders: Not set — /);
    assert.match(text, /Google Drive folder: Not set — /);
    for (const field of DIRECTORY_FIELDS) await applyConfig(c, field, values[field]);
    if (platform === "teams") await applyConfig(c, "agentDescription", "Saved with the General Save.", { batch: true });
    const stored = await c.stored();
    assert.equal(STORED.agentDescription(stored), platform === "teams" ? "Saved with the General Save." : values.agentDescription);
    assert.equal(STORED.agentHidden(stored), "on");
    // A folder the card showed read-only cannot be submitted.
    await assert.rejects(applyConfig(c, "workDir", own.b), /That setting was not on this card\. Reopen General\./);
    assert.equal(stored.workDir, own.a);
  });

  test(`${platform}: an approved member reads every configuration setting with the layer's reason`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins", agentDirectory: { description: "Shared helper", examples: ["one", "two"], hidden: false } } });
    const { body, text } = await card(await c.context());
    assert.deepEqual(configControls(body), {});
    assert.deepEqual(buttons(body, "settings.config"), []);
    for (const line of [/Work folder: Not set — \S/, /Additional folders: Not set — \S/, /Google Drive folder: Not set — \S/,
      /Agent description: Shared helper — Only someone who manages this conversation can change that\./, /Agent examples: one; two — /, /Hidden from the agent directory: Off — /]) assert.match(text, line);
  });

  test(`${platform}: a person's own direct message has no agent profile, and its folders are an admin's`, async () => {
    testLicenseEnv();
    const c = await conversation(platform, { dm: true, meta: PROFILE_FLAGS.worker });
    const { body, text } = await card(await c.context());
    assert.deepEqual(configControls(body), {});
    assert.doesNotMatch(text, /Agent directory|Agent description|Agent examples/);
    assert.match(text, /Work folder: Not set — \S/);
  });
}

test("a Teams batch card keeps configuration edits pending, saves them with General, and never re-checks an unchanged work folder", async () => {
  testLicenseEnv();
  // A work folder stored before the allowed root moved: the layer would refuse it if asked again.
  const outside = realpathSync(tempDir("cg-screens-outside-"));
  const c = await conversation("teams", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins", workDir: outside } });
  const ctx = await c.context({ batch: true });
  const { body } = await card(ctx, { batch: true });
  assert.equal(configControls(body).workDir.value, outside);
  assert.deepEqual(buttons(body, "settings.config"), [], "a batch card saves the configuration with General");
  // Leaving General keeps a changed control pending; the next render shows it.
  await captureGeneralDraft({ config_workDir: outside, config_agentDescription: "Pending description" }, ctx);
  assert.equal(generalPending(ctx), 1);
  assert.equal(configControls((await card(ctx, { batch: true })).body).agentDescription.value, "Pending description");
  // The General Save submits every input: only the changed one reaches the layer.
  const shown = (ctx.state.generalRendered as Record<string, Record<string, string>>).channel;
  await handleGeneral("settings.runtime.apply", { scope: "channel", channel_engine: shown.engine, channel_model: shown.model, channel_effort: shown.effort,
    config_workDir: outside, config_agentDescription: "Pending description" }, ctx, ui);
  const stored = await c.stored();
  assert.equal(stored.workDir, outside, "the stored work folder is kept as it was");
  assert.equal(STORED.agentDescription(stored), "Pending description");
  assert.equal(generalPending(ctx), 0);
  assert.match(String(ctx.state.notice), /^Channel configuration saved\./);
  // A thread Apply refuses a configuration change: it belongs to the whole conversation.
  const thread = await c.context({ batch: true });
  await card(thread, { batch: true });
  await assert.rejects(handleGeneral("settings.runtime.apply", { scope: "thread", config_agentDescription: "elsewhere" }, thread, ui), /apply to the whole conversation/);
});

test("a Teams batch Save refuses a configuration setting somebody changed after the card showed it", async () => {
  testLicenseEnv();
  const c = await conversation("teams", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const ctx = await c.context({ batch: true });
  await card(ctx, { batch: true });
  await store.saveChannelMeta(c.entry.slug, { ...(await c.stored()), agentDirectory: { description: "Changed elsewhere", examples: [], hidden: false } });
  const shown = (ctx.state.generalRendered as Record<string, Record<string, string>>).channel;
  await assert.rejects(handleGeneral("settings.runtime.apply", { scope: "channel", channel_engine: shown.engine, channel_model: shown.model, channel_effort: shown.effort,
    config_agentDescription: "Mine" }, ctx, ui), /These settings changed while you were editing/);
  assert.equal(STORED.agentDescription(await c.stored()), "Changed elsewhere");
});

test("a Google Chat card carries the configuration inputs to the chat system, and its click reader reads them back", async () => {
  testLicenseEnv();
  const c = await conversation("googlechat", { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const own = projects();
  const options = { connector: { botUserId: "users/bot", api: { listMembers: async () => [] } }, authorize: async () => ({ entry: c.entry, meta: await c.stored(), members: [] }) };
  const state = (await c.context()).state;
  type Widget = { textInput?: { name: string; type: string }; buttonList?: { buttons: { onClick?: { action?: { function: string; parameters: { key: string; value: string }[] } } }[] } };
  const built = await buildGoogleChatSettings(state, "screens-config", options) as { sections: { widgets: Widget[] }[] };
  const widgets = built.sections.flatMap((section) => section.widgets);
  const inputs = Object.fromEntries(widgets.filter((widget) => widget.textInput).map((widget) => [widget.textInput!.name, widget.textInput!.type]));
  assert.equal(inputs.config_extraFolders, "MULTIPLE_LINE");
  assert.equal(inputs.config_workDir, "SINGLE_LINE");
  const apply = widgets.flatMap((widget) => widget.buttonList?.buttons || []).map((button) => button.onClick?.action)
    .find((action) => action?.parameters.some((item) => item.key === "field" && JSON.parse(item.value) === "extraFolders"));
  assert.ok(apply, "the additional folders have an Apply button");
  const event = { action: { function: apply!.function, parameters: apply!.parameters },
    formInputs: { config_extraFolders: { stringInputs: { value: [`rw ${own.a}\nro ${own.b}`] } } } };
  const { action, data } = googleChatActionData(event);
  assert.equal(data.config_extraFolders, `rw ${own.a}\nro ${own.b}`, "the click reader keeps the typed lines");
  await handleGoogleChatSettings(action, data, state, "screens-config", options);
  assert.equal(STORED.extraFolders(await c.stored()), `rw ${own.a}\nro ${own.b}`);
});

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
  const src = readFileSync(new URL("../src/platforms/conversation-settings/general.ts", import.meta.url), "utf8");
  // One reader per render: the views and the runtime rows' lists (test/chat-runtime-choices.test.ts).
  const render = src.slice(src.indexOf("export async function renderGeneral("));
  assert.match(render.slice(0, 400), /const reader = conversationSettingsReader\(ctx\)/);
  // Two reads: the form's (mode, access and configuration together), and the VPN's on its own,
  // whose status helper is slow (src/gateway/settings/vpn.ts).
  assert.deepEqual(src.match(/reader\.describe\(\{[^}]*\}\)/g), ["reader.describe({ keys })", "reader.describe({ keys: [VPN_ENABLED] })"]);
  assert.doesNotMatch(src, /getChannelVpnStatus|setChannelVpnEnabled|unconfiguredChannelVpnStatus/);
  // The card's own rules about who changes the mode and its options are gone.
  assert.doesNotMatch(src, /ADMIN_POSTURE|accessChoices|Admin \(full access\)', value/);
  const door = readFileSync(new URL("../src/platforms/conversation-settings/door.ts", import.meta.url), "utf8");
  assert.match(door, /export function conversationSettingsReader\([\s\S]*?admittedDoor\(ctx\)[\s\S]*?describeSettings\(/);
});

// ── The VPN: one switch through the settings layer, its status from the layer's view ────────────

/** Replace the VPN control the built-in setting uses with one that records every call (child process only). */
async function mockVpnControl() {
  const control = {
    status: { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: VPN_OFF } as VpnStatus,
    statusCalls: [] as string[],
    setCalls: [] as { channelId: string; enabled: boolean; source: string; authorized: boolean }[],
    async getStatus(channelId: string): Promise<VpnStatus> { control.statusCalls.push(channelId); return { ...control.status }; },
    async setEnabled(channelId: string, enabled: boolean, options: { actor: string; source: string; authorize(): Promise<boolean> }): Promise<VpnStatus> {
      const authorized = await options.authorize();
      control.setCalls.push({ channelId, enabled, source: options.source, authorized });
      if (!authorized) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      control.status = enabled ? { ...control.status, enabled: true, state: "starting", message: VPN_CONNECTING } : { ...control.status, enabled: false, running: false, state: "off", message: VPN_OFF };
      return { ...control.status };
    },
  };
  const real = await import("../src/gateway/channel-vpn-control.js");
  mock.module("../src/gateway/channel-vpn-control.js", { namedExports: { ...real, getChannelVpnStatus: control.getStatus, setChannelVpnEnabled: control.setEnabled } });
  return control;
}

/** What each person's card shows of the VPN, and what their clicks did, on both chat systems. */
async function vpnChild(): Promise<Record<string, unknown>> {
  const control = vpnControl!;
  testLicenseEnv();
  const out: Record<string, unknown> = {};
  const vpnRows = (body: Row[]) => {
    const at = body.findIndex((row) => row.text === "VPN" && (row as { weight?: string }).weight === "Bolder");
    return body.slice(at + 1);
  };
  const seen = async (ctx: Ctx, options: { batch?: boolean } = {}) => {
    const { body } = await card(ctx, options);
    const rows = vpnRows(body);
    return { text: rows.filter((row) => row.type === "TextBlock").map((row) => row.text), buttons: buttons(rows, "settings.vpn").map((action) => ({ title: action.title, enabled: action.data.enabled })) };
  };
  for (const platform of PLATFORMS) {
    const record: Record<string, unknown> = {};
    const reset = (status: Partial<VpnStatus> = {}) => { control.status = { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: VPN_OFF, ...status }; control.setCalls.length = 0; };
    // A conversation without a VPN service: the card says so and the status helper never runs.
    const bare = await conversation(platform, { admin: true, meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
    const bareCtx = await bare.context();
    record.unconfigured = await seen(bareCtx);
    record.unconfiguredStatusCalls = control.statusCalls.filter((id) => id === bareCtx.channelId).length;
    // A manager turns it on, then off.
    reset();
    const managed = await conversation(platform, { meta: { ...PROFILE_FLAGS.worker, manageAccess: "members", allowNetwork: true, vpnService: { version: 1 } } });
    record.managerOff = await seen(await managed.context());
    if (platform === "teams") record.managerBatch = await seen(await managed.context({ batch: true }), { batch: true });
    const onCtx = await managed.context();
    await card(onCtx);
    await handleGeneral("settings.vpn", { enabled: true }, onCtx, ui);
    record.notice = onCtx.state.notice;
    record.managerOn = await seen(await managed.context());
    await handleGeneral("settings.vpn", { enabled: false }, await managed.context(), ui);
    record.setCalls = control.setCalls.map(({ enabled, source, authorized }) => ({ enabled, source, authorized }));
    // Network off: turning it on is withheld, in the layer's words, and the card offers no button.
    reset({ allowNetwork: false });
    record.networkOff = await seen(await managed.context());
    // A member reads the status and why they cannot change it; a click is refused before the control.
    reset();
    const member = await conversation(platform, { meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins", allowNetwork: true, vpnService: { version: 1 } } });
    record.member = await seen(await member.context());
    record.memberClick = await handleGeneral("settings.vpn", { enabled: true }, await member.context(), ui).then(() => "accepted", (error: Error) => error.message);
    record.memberSetCalls = control.setCalls.length;
    out[platform] = record;
  }
  return out;
}

function runVpnChild(): Record<string, Record<string, unknown>> {
  const env = { ...testEnvironment(process.env), CG_CHAT_SCREENS_VPN_CHILD: "1" };
  const stdout = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 180_000, stdio: ["ignore", "pipe", "pipe"] });
  const line = stdout.trim().split("\n").filter((text) => text.startsWith("{")).at(-1);
  assert.ok(line, `the VPN child printed its record:\n${stdout}`);
  return JSON.parse(line) as Record<string, Record<string, unknown>>;
}

test("the VPN section shows the settings layer's view and switches through it, on Teams and Google Chat", () => {
  const out = runVpnChild();
  for (const platform of PLATFORMS) {
    const record = out[platform];
    const source = platform === "teams" ? "teams_settings" : "googlechat_settings";
    assert.deepEqual(record.unconfigured, { text: ["VPN is not configured. An administrator must import the profile and prepare the service first."], buttons: [] }, platform);
    assert.equal(record.unconfiguredStatusCalls, 0, `${platform}: no status helper for a conversation without a VPN service`);
    assert.deepEqual(record.managerOff, { text: [VPN_OFF], buttons: [{ title: "Enable VPN", enabled: true }] }, platform);
    if (platform === "teams") {
      assert.deepEqual(record.managerBatch, { text: [VPN_OFF, "VPN buttons act immediately; they are not part of the pending General changes."], buttons: [{ title: "Enable VPN", enabled: true }] });
    }
    assert.equal(record.notice, "VPN request completed. Status reflects the current service state.");
    assert.deepEqual(record.managerOn, { text: [VPN_CONNECTING], buttons: [{ title: "Disable VPN", enabled: false }] }, platform);
    assert.deepEqual(record.setCalls, [{ enabled: true, source, authorized: true }, { enabled: false, source, authorized: true }], platform);
    assert.deepEqual(record.networkOff, { text: [VPN_OFF, "Turn on Network for this channel before enabling VPN."], buttons: [] }, platform);
    const member = record.member as { text: string[]; buttons: unknown[] };
    assert.equal(member.text[0], VPN_OFF);
    assert.match(member.text[1], /^Only someone who manages this conversation can change that\./, platform);
    assert.deepEqual(member.buttons, []);
    assert.match(String(record.memberClick), /^Only someone who manages this conversation can change that\./, platform);
    assert.equal(record.memberSetCalls, 0, `${platform}: a refused click never reaches the control`);
  }
});
