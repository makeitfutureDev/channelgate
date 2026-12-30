// The Slack Settings page's mode, option, approved-harness, access and configuration controls are
// drawn from the settings layer's own answer for the person who opened it (src/slack/app.js
// settingsModalViews → src/gateway/settings/service.ts describeSettings), asked through the door
// the page's controls write through. Each case renders the page as settingsRootView does (the views
// beside the page flags), and every mode and option the page offers is then dispatched through the
// page's own handler path and must be accepted; every configuration input the page offers is saved
// through the modal's own submission handler.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
// The folders a page may set: inside this allowed root only.
const ROOT = realpathSync(tempDir("cg-slack-screens-root-"));
process.env.CG_FS_ROOT = ROOT;
const folder = (...parts: string[]) => { const at = path.join(ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { PROFILE_FLAGS, channelMode } = await load("../src/gateway/modes.js");
const { SHARED_ADMIN_REFUSAL } = await load("../src/gateway/settings/authority.ts");
const { accessFieldForm } = await load("../src/slack/access-settings.js");
const {
  applyDmPostureControl, channelSettingsContext, channelSettingsEditOptions, handleSettingsFormSubmission, saveAccessSettings, saveSettingsConfig,
  settingsClickAdmission, settingsModalViews,
} = await load("../src/slack/app.js");
const {
  buildChannelSettingsView, offeredModeFlags, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID, CHANNEL_SETTINGS_HARNESSES_ACTION_ID,
} = await load("../src/slack/channel-settings.js");

type Block = { block_id?: string; type: string; accessory?: Element; elements?: Element[]; element?: Element; text?: { text: string } };
type Element = { action_id?: string; type: string; options?: { value: string }[]; initial_option?: { value: string }; initial_options?: { value: string }[]; initial_value?: string; multiline?: boolean };
type View = { blocks: Block[]; submit?: { text: string }; private_metadata?: string };
type Meta = Record<string, unknown>;

const ACCESS_PREFIX = "cg_channel_settings_access_field_";
const elements = (view: View): Element[] => view.blocks.flatMap((block) => [...(block.accessory ? [block.accessory] : []), ...(block.elements || [])]);
const byAction = (view: View, id: string) => elements(view).find((element) => element.action_id === id);
const values = (element: Element | undefined) => (element?.options || []).map((entry) => entry.value);
const text = (view: View) => JSON.stringify(view.blocks);
const FLAG_FIELDS = ["autoMode", "cleanMode", "allowNetwork", "skillRuntimeSwap"];
const READS: Record<string, (meta: Meta) => unknown> = {
  autoMode: (meta) => Boolean(meta.autoMode), cleanMode: (meta) => Boolean(meta.cleanMode),
  allowNetwork: (meta) => Boolean(meta.allowNetwork), skillRuntimeSwap: (meta) => Boolean(meta.skillRuntimeSwap),
};

let counter = 0;
async function conversation({ dm = false, owner = "", meta = {} }: { dm?: boolean; owner?: string; meta?: Meta } = {}) {
  const channelId = `${dm ? "D" : "C"}0SCREEN${++counter}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `screens-${counter}`, type: dm ? "im" : "channel", isDM: dm });
  const record = { ...store.defaultChannelMeta({ channelId, name: entry.name, type: dm ? "im" : "channel", isDM: dm }), ...(dm ? { dmUserId: owner, template: "custom" } : {}), ...meta };
  await store.saveChannelMeta(entry.slug, record);
  return { entry: { ...entry, channelId }, channelId };
}

/** The page as settingsRootView builds it for this person: the stored record, its views, the page flags. */
async function page(entry: { slug: string; channelId: string }, viewer: string, tab = "agent") {
  const meta = await store.getChannelMeta(entry.slug);
  const roles = await store.getUser(viewer) || {};
  const settings = await settingsModalViews(entry, meta, viewer);
  const state = { channelId: entry.channelId, slug: entry.slug, threadTs: "", ownerId: viewer };
  const view = buildChannelSettingsView({ isDM: Boolean(meta.isDM), mode: meta, access: meta, runtime: { approvedEngines: meta.approvedEngines ?? null, harnessOptions: [] } }, state, {
    tab, settings, ...channelSettingsEditOptions(meta, Boolean(roles.isAdmin), { authorId: viewer, isApprovedUser: Boolean(roles.approved) }),
  }) as View;
  return { meta, view, state };
}

// A members list for the access writes, as channelSettingsContext reads it.
const client = (members: string[]) => ({
  conversations: { members: async () => ({ members }) },
  users: { info: async ({ user }: { user: string }) => ({ user: { id: user, is_bot: false, name: user } }) },
});

/** Every mode and option box the page offers, dispatched one at a time through the page's handler path. */
type Restore = (slug: string, meta: Meta) => Promise<unknown>;
async function dispatchEveryOffer(entry: { slug: string; channelId: string }, viewer: string, members: string[], restore: Restore = (slug, meta) => store.saveChannelMeta(slug, meta)) {
  const accepted: string[] = [];
  const { meta: initial, view, state } = await page(entry, viewer);
  const dm = Boolean(initial.isDM);
  const modeId = dm ? CHANNEL_SETTINGS_DM_MODE_ACTION_ID : `${ACCESS_PREFIX}mode`;
  const flagsId = dm ? CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID : `${ACCESS_PREFIX}flags`;
  const apply = async (actionId: string, action: Record<string, unknown>) => {
    const meta = await store.getChannelMeta(entry.slug);
    if (dm) {
      return applyDmPostureControl({ entry, meta, clicker: viewer, admission: settingsClickAdmission(async () => {}), actionId, action, view });
    }
    const field = actionId === modeId ? "mode" : "flags";
    return (await saveAccessSettings(client(members), state, viewer, accessFieldForm(meta, field, action, { offered: offeredModeFlags(view) }))).saved;
  };
  for (const mode of values(byAction(view, modeId))) {
    await restore(entry.slug, initial);
    const saved = await apply(modeId, { selected_option: { value: mode } });
    assert.equal(channelMode(saved), mode, `mode ${mode}`);
    accepted.push(`mode:${mode}`);
  }
  const boxes = byAction(view, flagsId);
  const offered = values(boxes);
  const ticked = new Set((boxes?.initial_options || []).map((entry) => entry.value));
  for (const flag of offered) {
    await restore(entry.slug, initial);
    const next = new Set(ticked);
    if (next.has(flag)) next.delete(flag); else next.add(flag);
    const saved = await apply(flagsId, { selected_options: [...next].map((value) => ({ value })) });
    assert.equal(READS[flag](saved), next.has(flag), `${flag} turned ${next.has(flag) ? "on" : "off"}`);
    // A switch the page did not offer kept its value.
    for (const other of FLAG_FIELDS.filter((field) => !offered.includes(field))) assert.equal(READS[other](saved), READS[other](initial), `${other} untouched`);
    accepted.push(`flag:${flag}`);
  }
  await restore(entry.slug, initial);
  return accepted;
}

test("a person's own direct message: no Admin mode, no Internet or Clean box, Auto as the layer says", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_OWNER", { approved: true, isAdmin: false });
  const { entry } = await conversation({ dm: true, owner: "U_SCREEN_OWNER", meta: PROFILE_FLAGS.worker });
  const { view } = await page(entry, "U_SCREEN_OWNER");
  assert.deepEqual(values(byAction(view, CHANNEL_SETTINGS_DM_MODE_ACTION_ID)), ["read", "worker"]);
  const boxes = values(byAction(view, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID));
  assert.ok(boxes.includes("autoMode"), "the owner switches Auto in their own direct message");
  assert.equal(boxes.includes("allowNetwork"), false);
  assert.equal(boxes.includes("cleanMode"), false);
  // What the owner may not change is shown with its value and the layer's reason.
  assert.match(text(view), /\*Clean\* · off · \*Internet\* · off · 🔒 Only organization admins can change that\./);
  assert.deepEqual(await dispatchEveryOffer(entry, "U_SCREEN_OWNER", []), ["mode:read", "mode:worker", ...boxes.map((flag) => `flag:${flag}`)]);
});

test("a direct message left in Admin mode or Clean keeps showing it, and its owner's other boxes still save", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_OWNER2", { approved: true, isAdmin: false });
  const { entry } = await conversation({ dm: true, owner: "U_SCREEN_OWNER2", meta: { ...PROFILE_FLAGS.admin, profile: "admin", cleanMode: true } });
  const { view } = await page(entry, "U_SCREEN_OWNER2");
  const mode = byAction(view, CHANNEL_SETTINGS_DM_MODE_ACTION_ID);
  // The stored Admin mode stays listed (locked) so the dropdown shows the truth.
  assert.deepEqual(values(mode), ["read", "worker", "admin"]);
  assert.equal(mode?.initial_option?.value, "admin");
  assert.equal(values(byAction(view, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID)).includes("cleanMode"), false);
  assert.match(text(view), /\*Clean\* · on/);
  // Picking Admin again is no change; every other offer is accepted, and Clean stays on.
  const accepted = await dispatchEveryOffer(entry, "U_SCREEN_OWNER2", []);
  assert.ok(accepted.includes("mode:read") && accepted.includes("flag:autoMode"));
  assert.equal((await store.getChannelMeta(entry.slug)).cleanMode, true);
});

test("selecting Admin immediately after Clean in the same Slack view preserves both options", async () => {
  testLicenseEnv();
  const admin = "U_SCREEN_FAST";
  await store.setUser(admin, { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, profile: "worker", autoMode: true } });
  const { meta, view, state } = await page(entry, admin);
  const { settingsActionRoute } = await load("../src/slack/settings-modal/actions.ts");
  // Both click handlers have read the original record before the first save completes.
  const click = async (field: string, payload: Meta) => {
    const actionId = `${ACCESS_PREFIX}${field}`;
    await settingsActionRoute(actionId).run({
      actionId, action: payload, body: { view }, client: client([admin]), clicker: admin,
      entry, meta, state, userIsAdmin: true, updateCurrent: async () => ({}),
    });
  };
  await click("flags", { selected_options: [{ value: "autoMode" }, { value: "cleanMode" }] });
  assert.equal((await store.getChannelMeta(entry.slug)).cleanMode, true);
  await click("mode", { selected_option: { value: "admin" } });
  const saved = await store.getChannelMeta(entry.slug);
  assert.deepEqual([channelMode(saved), saved.autoMode, saved.cleanMode], ["admin", true, true]);
  const { getDb } = await load("../src/db/index.js");
  const events = getDb().prepare("SELECT data FROM events WHERE event = 'channel_meta_changed' AND slug = ? AND author = ? ORDER BY id").all(entry.slug, admin);
  const changes = events.map(({ data }: { data: string }) => JSON.parse(data).changes);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[0].cleanMode, { from: false, to: true });
  assert.deepEqual(changes[1].profile, { from: "worker", to: "admin" });
  assert.equal(Object.hasOwn(changes[1], "cleanMode"), false);
});

test("an organization admin in a channel is offered Admin mode and every option", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_ADMIN", { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const { view } = await page(entry, "U_SCREEN_ADMIN");
  assert.deepEqual(values(byAction(view, `${ACCESS_PREFIX}mode`)), ["read", "worker", "admin"]);
  assert.deepEqual(values(byAction(view, `${ACCESS_PREFIX}flags`)), FLAG_FIELDS);
  assert.ok(byAction(view, CHANNEL_SETTINGS_HARNESSES_ACTION_ID), "an Enterprise admin approves harnesses");
  const access = (await page(entry, "U_SCREEN_ADMIN", "access")).view;
  assert.deepEqual(values(byAction(access, `${ACCESS_PREFIX}access`)), ["approved", "admins", "none"]);
  assert.deepEqual(values(byAction(access, `${ACCESS_PREFIX}manageAccess`)), ["admins", "members", "custom"]);
  assert.deepEqual(await dispatchEveryOffer(entry, "U_SCREEN_ADMIN", ["U_SCREEN_ADMIN"]), ["mode:read", "mode:worker", "mode:admin", ...FLAG_FIELDS.map((flag) => `flag:${flag}`)]);
});

test("an approved member of a channel reads the mode and access with the layer's reasons", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_MEMBER", { approved: true, isAdmin: false });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, autoMode: true, manageAccess: "admins" } });
  const { view } = await page(entry, "U_SCREEN_MEMBER");
  assert.equal(elements(view).some((element) => String(element.action_id || "").startsWith(ACCESS_PREFIX)), false);
  assert.ok(text(view).includes(`*Mode* · Worker · *Auto-approve* · on · 🔒 ${SHARED_ADMIN_REFUSAL}`));
  assert.match(text(view), /\*Clean\* · off · \*Internet\* · off · 🔒 Only organization admins can change that\./);
  // A channel has no owner: the reason names its managers only, never a direct message.
  assert.match(text(view), /\*Skill model swap\* · off · 🔒 Only someone who manages this conversation can change that\./);
  assert.doesNotMatch(text(view), /direct message/);
  assert.equal(byAction(view, CHANNEL_SETTINGS_HARNESSES_ACTION_ID), undefined);
  assert.match(text(view), /Approved harnesses · Enterprise\* · All harnesses · 🔒 Only organization admins can change that\./);
  const access = (await page(entry, "U_SCREEN_MEMBER", "access")).view;
  assert.equal(elements(access).some((element) => String(element.action_id || "").startsWith(ACCESS_PREFIX)), false);
  assert.match(text(access), /🔒 Only someone who manages this conversation can change that\./);
  assert.deepEqual(await dispatchEveryOffer(entry, "U_SCREEN_MEMBER", ["U_SCREEN_MEMBER"]), []);
});

test("without Enterprise, skill model swap is offered only as turning it off, and the approved harnesses are read-only", async () => {
  await store.setUser("U_SCREEN_ADMIN2", { approved: true, isAdmin: true });
  const { entry: on } = await conversation({ meta: { ...PROFILE_FLAGS.worker, skillRuntimeSwap: true, manageAccess: "admins" } });
  const { entry: off } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  testLicenseEnv({ tier: "free" });
  // Putting the record back as it was is the test's own write, past the store's Enterprise gate.
  const restore: Restore = async (slug, meta) => {
    testLicenseEnv();
    try { await store.saveChannelMeta(slug, meta); } finally { testLicenseEnv({ tier: "free" }); }
  };
  try {
    const kept = (await page(on, "U_SCREEN_ADMIN2")).view;
    const boxes = byAction(kept, `${ACCESS_PREFIX}flags`);
    assert.ok(values(boxes).includes("skillRuntimeSwap"));
    assert.ok((boxes?.initial_options || []).some((entry) => entry.value === "skillRuntimeSwap"));
    assert.doesNotMatch(text(kept), /Enterprise required; turn off to clear/);
    // No control for the approved harnesses: the line says why.
    assert.equal(byAction(kept, CHANNEL_SETTINGS_HARNESSES_ACTION_ID), undefined);
    assert.match(text(kept), /Approved harnesses · Enterprise\* · All harnesses · 🔒 Changing a channel's approved harnesses requires an active Enterprise license\./);
    const offers = await dispatchEveryOffer(on, "U_SCREEN_ADMIN2", ["U_SCREEN_ADMIN2"], restore);
    assert.ok(offers.includes("flag:skillRuntimeSwap"), "turning it off is accepted");

    const closed = (await page(off, "U_SCREEN_ADMIN2")).view;
    assert.equal(values(byAction(closed, `${ACCESS_PREFIX}flags`)).includes("skillRuntimeSwap"), false);
    assert.match(text(closed), /\*Skill model swap\* · off · 🔒 Skill-specific engine and model switching requires an active Enterprise license\./);
    assert.ok((await dispatchEveryOffer(off, "U_SCREEN_ADMIN2", ["U_SCREEN_ADMIN2"], restore)).length > 0);
  } finally {
    testLicenseEnv();
  }
});

test("the page asks the settings layer once per build, through the door its controls write through", async () => {
  const { readFileSync } = await import("node:fs");
  // The page's builder and its settings-layer reads (src/slack/settings-modal/snapshot.ts); the
  // modal is opened, and its other controls handled, from app.js and the folder's other modules.
  const src = readFileSync(new URL("../src/slack/settings-modal/snapshot.ts", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/slack/app.js", import.meta.url), "utf8");
  const others = ["access", "save", "custom-mcp", "composio", "vpn-automation"]
    .map((name) => readFileSync(new URL(`../src/slack/settings-modal/${name}.ts`, import.meta.url), "utf8")).join("\n");
  const root = src.match(/async function settingsRootView\([\s\S]*?\n}\n/)?.[0] || "";
  assert.equal((root.match(/settingsModalViews\(/g) || []).length, 1);
  assert.equal(([src, app, others].join("\n").match(/describeSettings\(/g) || []).length, 1, "one describeSettings call, in settingsModalViews");
  const views = src.match(/export async function settingsModalViews\([\s\S]*?\n}\n/)?.[0] || "";
  assert.match(views, /settingsRuntimeDoor\(viewerId,/);
  // The VPN's status helper is slow: its view is read on its own, after the modal opened, through
  // the same door — never while a page is built.
  const vpn = src.match(/export async function settingsVpnView\([\s\S]*?\n}\n/)?.[0] || "";
  assert.match(vpn, /describe = describeSettings/);
  assert.match(vpn, /settingsRuntimeDoor\(viewerId,/);
  assert.doesNotMatch(root, /settingsVpnView|VPN_ENABLED/);
  const open = app.match(/async function openChannelSettings\([\s\S]*?\n}\n/)?.[0] || "";
  assert.ok(open.indexOf("views.open") < open.indexOf("hydrateChannelVpnSettings"), "the VPN is read after the modal opened");
  // The page's own rules are gone: no flag of its own decides the mode, the options, the approved
  // harnesses or access.
  const options = channelSettingsEditOptions({}, true, { authorId: "U1", isApprovedUser: true });
  for (const retired of ["canEnableAdmin", "canApproveHarnesses", "canEditAccess"]) assert.equal(Object.hasOwn(options, retired), false, retired);
  assert.doesNotMatch(readFileSync(new URL("../src/slack/channel-settings.js", import.meta.url), "utf8"), /enterpriseFeatureEnabled|canEnableAdmin|canApproveHarnesses|canEditAccess/);
});

// ── The conversation's configuration: work folder, additional folders, Drive folder, agent profile ──
const CONFIG_PREFIX = "cg_config_";
const DIRECTORY_FIELDS = ["agentDescription", "agentExamples", "agentHidden"];
const CONFIG_FIELDS = ["workDir", "extraFolders", "driveFolder", ...DIRECTORY_FIELDS];
const fieldOf = (block: Block) => String(block.block_id || "").slice(CONFIG_PREFIX.length).split("_")[0];
/** The page's configuration inputs, by field. */
const configInputs = (view: View) => Object.fromEntries(view.blocks.filter((block) => block.type === "input" && String(block.block_id || "").startsWith(CONFIG_PREFIX)).map((block) => [fieldOf(block), block]));
let folders = 0;
const projects = () => { const n = ++folders; return { a: folder("Projects", `a-${n}`), b: folder("Projects", `b-${n}`) }; };
const DRIVE_LINK = "https://drive.google.com/drive/folders/slackScreens123";
/** What a configuration setting holds in a stored record. */
const STORED: Record<string, (meta: Meta) => unknown> = {
  workDir: (meta) => meta.workDir || "",
  extraFolders: (meta) => (Array.isArray(meta.extraFolders) ? meta.extraFolders.map((entry: { mode: string; path: string }) => `${entry.mode} ${entry.path}`).join("\n") : ""),
  driveFolder: (meta) => meta.syncDriveFolder || "",
  agentDescription: (meta) => (meta.agentDirectory as { description?: string } | undefined)?.description || "",
  agentExamples: (meta) => ((meta.agentDirectory as { examples?: string[] } | undefined)?.examples || []).join("\n"),
  agentHidden: (meta) => Boolean((meta.agentDirectory as { hidden?: boolean } | undefined)?.hidden),
};

/**
 * The page submitted with Save, as Slack hands it to the view submission handler: every input
 * carries what it showed unless `typed` names a new value for its field. `extra` adds input blocks
 * the page did not draw (a forged submission).
 */
function submitted(view: View, typed: Record<string, string | boolean>, extra: Block[] = []): View & { state: { values: Record<string, unknown> } } {
  const blocks = [...view.blocks, ...extra];
  const values: Record<string, unknown> = {};
  for (const block of blocks.filter((entry) => entry.type === "input" && String(entry.block_id || "").startsWith(CONFIG_PREFIX))) {
    const element = block.element!;
    const field = fieldOf(block);
    if (element.type === "checkboxes") {
      const on = Object.hasOwn(typed, field) ? typed[field] === true : Boolean(element.initial_options?.length);
      values[block.block_id!] = { v: { type: "checkboxes", selected_options: on ? [{ value: "hidden" }] : [] } };
    } else {
      const text = Object.hasOwn(typed, field) ? String(typed[field]) : element.initial_value ?? "";
      values[block.block_id!] = { v: { type: "plain_text_input", value: text || null } };
    }
  }
  return { ...view, blocks, state: { values } };
}

/** Save the page through the modal's own submission handler: what Slack is answered. */
async function save(viewer: string, view: View, typed: Record<string, string | boolean>, extra: Block[] = []) {
  const answers: unknown[] = [];
  await handleSettingsFormSubmission({ ack: async (answer?: unknown) => { answers.push(answer); }, body: { user: { id: viewer } }, view: submitted(view, typed, extra), client: client([viewer]) });
  assert.equal(answers.length, 1, "Slack is answered once");
  return answers[0] as undefined | { response_action: string; errors: Record<string, string> };
}

test("an organization admin edits every configuration setting on the Agent page and saves them in one go", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_ADMIN", { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const { view } = await page(entry, "U_SCREEN_CFG_ADMIN");
  const inputs = configInputs(view);
  assert.deepEqual(Object.keys(inputs), CONFIG_FIELDS);
  assert.equal(view.submit?.text, "Save", "inputs need the modal's Save");
  assert.equal(inputs.extraFolders.element?.multiline, true);
  assert.equal(inputs.agentExamples.element?.multiline, true);
  assert.equal(inputs.workDir.element?.multiline, undefined);
  // The default folder a run uses is the work folder's status line.
  assert.match(JSON.stringify(inputs.workDir), /Default gateway folder/);
  const { a, b } = projects();
  const typed = { workDir: a, extraFolders: `ro ${b}`, driveFolder: DRIVE_LINK,
    agentDescription: "Answers questions about the screens test project.", agentExamples: "Summarize the open issues\nDraft the release notes", agentHidden: true };
  assert.equal(await save("U_SCREEN_CFG_ADMIN", view, typed), undefined, "saved: the modal closes");
  const stored = await store.getChannelMeta(entry.slug);
  for (const field of CONFIG_FIELDS) assert.deepEqual(STORED[field](stored), typed[field as keyof typeof typed], field);
  // Drawn again, the inputs show what is stored now; a Save with nothing changed writes nothing.
  const again = (await page(entry, "U_SCREEN_CFG_ADMIN")).view;
  assert.equal(configInputs(again).workDir.element?.initial_value, a);
  assert.notEqual(configInputs(again).workDir.block_id, inputs.workDir.block_id, "a new value is a new block, so Slack shows it");
  assert.equal(await save("U_SCREEN_CFG_ADMIN", again, {}), undefined);
  assert.deepEqual(await store.getChannelMeta(entry.slug), stored);
});

test("a refused value is shown under its own field in the layer's words, and nothing of the Save is stored", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_ADMIN2", { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const before = await store.getChannelMeta(entry.slug);
  const { view } = await page(entry, "U_SCREEN_CFG_ADMIN2");
  const inputs = configInputs(view);
  const answer = await save("U_SCREEN_CFG_ADMIN2", view, { workDir: "/definitely/not/inside/the/root", agentDescription: "Not saved with a refused folder." });
  assert.equal(answer?.response_action, "errors");
  assert.deepEqual(Object.keys(answer!.errors), [inputs.workDir.block_id]);
  assert.match(answer!.errors[inputs.workDir.block_id!], /^That path doesn't exist or is outside the allowed root/);
  assert.deepEqual(await store.getChannelMeta(entry.slug), before);
  // A Drive link that is no Drive link lands under the Drive field.
  const drive = await save("U_SCREEN_CFG_ADMIN2", view, { driveFolder: "not a link" });
  assert.deepEqual(Object.keys(drive!.errors), [inputs.driveFolder.block_id]);
  assert.match(drive!.errors[inputs.driveFolder.block_id!], /Google Drive folder link/);
});

test("an unchanged stored work folder is never checked again by an unrelated Save", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_ADMIN3", { approved: true, isAdmin: true });
  // A work folder stored before the allowed root moved: the layer would refuse it if asked again.
  const outside = realpathSync(tempDir("cg-slack-screens-outside-"));
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins", workDir: outside } });
  const { view } = await page(entry, "U_SCREEN_CFG_ADMIN3");
  assert.equal(configInputs(view).workDir.element?.initial_value, outside);
  assert.equal(await save("U_SCREEN_CFG_ADMIN3", view, { agentDescription: "Only the description changed." }), undefined);
  const stored = await store.getChannelMeta(entry.slug);
  assert.equal(stored.workDir, outside, "the stored work folder is kept as it was");
  assert.equal(STORED.agentDescription(stored), "Only the description changed.");
});

test("a channel manager edits the agent profile; the folders are an admin's, and a forged folder change is refused", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_MANAGER", { approved: true, isAdmin: false });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "custom", managers: ["U_SCREEN_CFG_MANAGER"] } });
  const { view } = await page(entry, "U_SCREEN_CFG_MANAGER");
  assert.deepEqual(Object.keys(configInputs(view)), DIRECTORY_FIELDS);
  for (const label of ["Work folder", "Additional folders", "Google Drive folder"]) {
    assert.ok(text(view).includes(`*${label}* · `) && text(view).includes("🔒 Only organization admins can change that."), label);
  }
  assert.equal(await save("U_SCREEN_CFG_MANAGER", view, { agentDescription: "Release notes and changelogs.", agentExamples: "Draft the notes", agentHidden: true }), undefined);
  const stored = await store.getChannelMeta(entry.slug);
  assert.equal(STORED.agentDescription(stored), "Release notes and changelogs.");
  assert.equal(STORED.agentExamples(stored), "Draft the notes");
  assert.equal(STORED.agentHidden(stored), true);
  // A work-folder input the page did not draw for them, added to the submission: the layer refuses it.
  const forged: Block = { type: "input", block_id: `${CONFIG_PREFIX}workDir_00000000`, element: { type: "plain_text_input" } };
  const answer = await save("U_SCREEN_CFG_MANAGER", (await page(entry, "U_SCREEN_CFG_MANAGER")).view, { workDir: projects().a }, [forged]);
  assert.deepEqual(answer, { response_action: "errors", errors: { [forged.block_id!]: "Only organization admins can change that." } });
  assert.equal((await store.getChannelMeta(entry.slug)).workDir, "");
});

test("a member reads every configuration setting with the layer's reason, and has nothing to save", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_MEMBER", { approved: true, isAdmin: false });
  const { a } = projects();
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins", workDir: a, agentDirectory: { description: "Ops helper", examples: [], hidden: false } } });
  const { view } = await page(entry, "U_SCREEN_CFG_MEMBER");
  assert.deepEqual(configInputs(view), {});
  assert.equal(view.submit, undefined, "no input, no Save");
  assert.ok(text(view).includes(`*Work folder* · \`${a}\` · 🔒 Only organization admins can change that.`));
  assert.match(text(view), /\*Agent description\* · Ops helper · 🔒 Only someone who manages this conversation can change that\./);
  assert.match(text(view), /\*Hidden from the agent directory\* · Off · 🔒/);
});

test("a person's own direct message has no directory profile, and its folders are an admin's", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_OWNER", { approved: true, isAdmin: false });
  const { entry } = await conversation({ dm: true, owner: "U_SCREEN_CFG_OWNER", meta: PROFILE_FLAGS.worker });
  const { view } = await page(entry, "U_SCREEN_CFG_OWNER");
  assert.deepEqual(configInputs(view), {});
  assert.doesNotMatch(text(view), /Agent directory|Agent description|Agent examples/);
  assert.match(text(view), /\*Work folder\* · Default · 🔒 Only organization admins can change that\./);
  // An admin in their own direct message edits the folders; still no profile.
  await store.setUser("U_SCREEN_CFG_OWNER2", { approved: true, isAdmin: true });
  const own = await conversation({ dm: true, owner: "U_SCREEN_CFG_OWNER2", meta: PROFILE_FLAGS.worker });
  const admin = (await page(own.entry, "U_SCREEN_CFG_OWNER2")).view;
  assert.deepEqual(Object.keys(configInputs(admin)), ["workDir", "extraFolders", "driveFolder"]);
  const { b } = projects();
  assert.equal(await save("U_SCREEN_CFG_OWNER2", admin, { extraFolders: `rw ${b}` }), undefined);
  assert.equal(STORED.extraFolders(await store.getChannelMeta(own.entry.slug)), `rw ${b}`);
});

// Slack drops an answer that comes after three seconds ("We had some trouble connecting") and the
// modal stays open, so a Save that would land later must not land at all: it runs under a budget
// below that window and, past it, is refused before it writes, under the first changed field.
test("a Save slower than Slack's window is refused before it writes, and says nothing was saved", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_SLOW", { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const before = await store.getChannelMeta(entry.slug);
  const { view, state } = await page(entry, "U_SCREEN_CFG_SLOW");
  const { readConfigSubmission } = await load("../src/slack/channel-settings.js");
  const changes = readConfigSubmission(submitted(view, { workDir: projects().a, agentDescription: "Late." }));
  const first = configInputs(view).workDir.block_id;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Slow at each step in turn: the member listing before anything is asked, then the check of
  // the clicker's standing right before the write (after the layer prepared the change).
  for (const slowAt of [true, false]) {
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    const context = async (slack: unknown, request: { verifyMembership: boolean }) => {
      if (request.verifyMembership === slowAt) { await sleep(120); setTimeout(finished, 50); }
      return channelSettingsContext(slack, request);
    };
    const answers: unknown[] = [];
    const started = Date.now();
    await saveSettingsConfig({ ack: async (answer?: unknown) => { answers.push(answer); }, client: client(["U_SCREEN_CFG_SLOW"]), state, clicker: "U_SCREEN_CFG_SLOW", changes }, { context, timeoutMs: 40 });
    assert.ok(Date.now() - started < 120, "Slack is answered when the budget runs out, not when the work ends");
    assert.deepEqual(answers, [{ response_action: "errors", errors: { [first!]: "That took too long; nothing was saved. Try again." } }]);
    await done;
    assert.deepEqual(await store.getChannelMeta(entry.slug), before, `nothing stored (slow ${slowAt ? "listing" : "recheck"})`);
  }
});

test("a Save lists the conversation's members once, and reads the clicker's standing again before it writes", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_CFG_ONCE", { approved: true, isAdmin: true });
  const { entry } = await conversation({ meta: { ...PROFILE_FLAGS.worker, manageAccess: "admins" } });
  const { view } = await page(entry, "U_SCREEN_CFG_ONCE");
  let listings = 0;
  const slack = client(["U_SCREEN_CFG_ONCE"]);
  const counting = { ...slack, conversations: { members: async () => { listings += 1; return slack.conversations.members(); } } };
  const answers: unknown[] = [];
  await handleSettingsFormSubmission({ ack: async (answer?: unknown) => { answers.push(answer); }, body: { user: { id: "U_SCREEN_CFG_ONCE" } },
    view: submitted(view, { agentDescription: "Listed once." }), client: counting });
  assert.deepEqual(answers, [undefined]);
  assert.equal(listings, 1);
  assert.equal(STORED.agentDescription(await store.getChannelMeta(entry.slug)), "Listed once.");
  // Demoted between opening the page and the write: the check right before the write refuses it.
  const { view: again, state } = await page(entry, "U_SCREEN_CFG_ONCE");
  const { readConfigSubmission } = await load("../src/slack/channel-settings.js");
  const changes = readConfigSubmission(submitted(again, { workDir: projects().a }));
  const context = async (slack2: unknown, request: { verifyMembership: boolean }) => {
    if (!request.verifyMembership) await store.setUser("U_SCREEN_CFG_ONCE", { approved: true, isAdmin: false });
    return channelSettingsContext(slack2, request);
  };
  const refused: unknown[] = [];
  await saveSettingsConfig({ ack: async (answer?: unknown) => { refused.push(answer); }, client: slack, state, clicker: "U_SCREEN_CFG_ONCE", changes }, { context });
  assert.equal((refused[0] as { response_action: string }).response_action, "errors");
  assert.equal((await store.getChannelMeta(entry.slug)).workDir, "");
});
