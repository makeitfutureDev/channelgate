// The Slack Settings page's mode, option, approved-harness and access controls are drawn from the
// settings layer's own answer for the person who opened it (src/slack/app.js settingsModalViews →
// src/gateway/settings/service.ts describeSettings), asked through the door the page's controls
// write through. Each case renders the page as settingsRootView does (the views beside the page
// flags), and every mode and option the page offers is then dispatched through the page's own
// handler path and must be accepted.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { PROFILE_FLAGS, channelMode } = await load("../src/gateway/modes.js");
const { SHARED_ADMIN_REFUSAL } = await load("../src/gateway/settings/authority.ts");
const { accessFieldForm } = await load("../src/slack/access-settings.js");
const { applyDmPostureControl, channelSettingsEditOptions, saveAccessSettings, settingsClickAdmission, settingsModalViews } = await load("../src/slack/app.js");
const {
  buildChannelSettingsView, offeredModeFlags, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID, CHANNEL_SETTINGS_HARNESSES_ACTION_ID,
} = await load("../src/slack/channel-settings.js");

type Block = { block_id?: string; type: string; accessory?: Element; elements?: Element[]; text?: { text: string } };
type Element = { action_id?: string; type: string; options?: { value: string }[]; initial_option?: { value: string }; initial_options?: { value: string }[] };
type View = { blocks: Block[] };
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

test("a person's own direct message: no Admin mode, no Internet or Lean box, Auto as the layer says", async () => {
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
  assert.match(text(view), /\*Lean\* · off · \*Internet\* · off · 🔒 Only organization admins can change that\./);
  assert.deepEqual(await dispatchEveryOffer(entry, "U_SCREEN_OWNER", []), ["mode:read", "mode:worker", ...boxes.map((flag) => `flag:${flag}`)]);
});

test("a direct message left in Admin mode or Lean keeps showing it, and its owner's other boxes still save", async () => {
  testLicenseEnv();
  await store.setUser("U_SCREEN_OWNER2", { approved: true, isAdmin: false });
  const { entry } = await conversation({ dm: true, owner: "U_SCREEN_OWNER2", meta: { ...PROFILE_FLAGS.admin, profile: "admin", cleanMode: true } });
  const { view } = await page(entry, "U_SCREEN_OWNER2");
  const mode = byAction(view, CHANNEL_SETTINGS_DM_MODE_ACTION_ID);
  // The stored Admin mode stays listed (locked) so the dropdown shows the truth.
  assert.deepEqual(values(mode), ["read", "worker", "admin"]);
  assert.equal(mode?.initial_option?.value, "admin");
  assert.equal(values(byAction(view, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID)).includes("cleanMode"), false);
  assert.match(text(view), /\*Lean\* · on/);
  // Picking Admin again is no change; every other offer is accepted, and Lean stays on.
  const accepted = await dispatchEveryOffer(entry, "U_SCREEN_OWNER2", []);
  assert.ok(accepted.includes("mode:read") && accepted.includes("flag:autoMode"));
  assert.equal((await store.getChannelMeta(entry.slug)).cleanMode, true);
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
  assert.match(text(view), /\*Lean\* · off · \*Internet\* · off · 🔒 Only organization admins can change that\./);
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
  const src = readFileSync(new URL("../src/slack/app.js", import.meta.url), "utf8");
  const root = src.match(/async function settingsRootView\([\s\S]*?\n}\n/)?.[0] || "";
  assert.equal((root.match(/settingsModalViews\(/g) || []).length, 1);
  assert.equal((src.match(/describeSettings\(/g) || []).length, 1, "one describeSettings call, in settingsModalViews");
  const views = src.match(/export async function settingsModalViews\([\s\S]*?\n}\n/)?.[0] || "";
  assert.match(views, /settingsRuntimeDoor\(viewerId,/);
  // The page's own rules are gone: no flag of its own decides the mode, the options, the approved
  // harnesses or access.
  const options = channelSettingsEditOptions({}, true, { authorId: "U1", isApprovedUser: true });
  for (const retired of ["canEnableAdmin", "canApproveHarnesses", "canEditAccess"]) assert.equal(Object.hasOwn(options, retired), false, retired);
  assert.doesNotMatch(readFileSync(new URL("../src/slack/channel-settings.js", import.meta.url), "utf8"), /enterpriseFeatureEnabled|canEnableAdmin|canApproveHarnesses|canEditAccess/);
});
