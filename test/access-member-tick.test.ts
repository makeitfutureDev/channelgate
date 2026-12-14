// One box of a member row on Settings → Access writes only what that box means. A row hands over
// BOTH of its boxes whichever one was clicked (the checkbox group reports its whole selection), so
// the unchanged box must leave its lists alone: ticking Manage once took a named member off the
// named members (`allowedUsers`), which is what keeps them in if the policy is narrowed later.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { memberAccessForm, memberCanUse } = await import("../src/slack/access-settings.js");
const { memberAccessLists } = await import("../src/gateway/settings/access.ts");
const { saveAccessSettings } = await import("../src/slack/app.js");
const store = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { PROFILE_FLAGS } = await import("../src/gateway/modes.js");

type Meta = Record<string, any>;
const A = "UMEMBERA", B = "UMEMBERB", ADMIN = "UTICKADMIN";
const approved = { isApprovedUser: true, isAdminUser: false };

async function fixture(access: string, extra: Meta = {}) {
  await store.ensureRoot();
  const channelId = `CTICK${access.toUpperCase()}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `tick-${access}`, type: "channel", isDM: false });
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  await store.setUser(A, { approved: true, isAdmin: false });
  await store.setUser(B, { approved: true, isAdmin: false });
  await store.saveChannelMeta(entry.slug, {
    ...store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false, platform: "slack" }), ...PROFILE_FLAGS.worker,
    access, manageAccess: "custom", managers: [], allowedUsers: [A, B], excludedUsers: [], ...extra,
  });
  const client = {
    conversations: { members: async () => ({ members: [ADMIN, A, B] }) },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, is_bot: false, name: user } }) },
  };
  return { client, state: { channelId, slug: entry.slug, ownerId: ADMIN }, slug: entry.slug };
}

// What the Slack member row's click does (src/slack/settings-modal/actions.ts memberRow): the row's
// whole selection as the two ticks, then the shared access save.
async function clickRow(fx: Awaited<ReturnType<typeof fixture>>, member: string, picked: string[]) {
  const meta = await store.getChannelMeta(fx.slug);
  const form = memberAccessForm(meta, member, { use: picked.includes("use"), manage: picked.includes("manage") }, approved);
  return (await saveAccessSettings(fx.client, fx.state, ADMIN, form)).saved as Meta;
}
const lastChange = (): Record<string, unknown> => {
  const row = getDb().prepare("SELECT data FROM events WHERE event = 'channel_meta_changed' ORDER BY rowid DESC LIMIT 1").get() as { data: string };
  return JSON.parse(row.data).changes;
};

for (const access of ["approved", "admins"]) {
  test(`policy ${access}: ticking only Manage changes only the managers, and unticking it gives them back`, async () => {
    const fx = await fixture(access);
    // A's row shows Use ticked (A is named, and under "approved" admitted anyway); the click adds Manage.
    assert.equal(memberCanUse(await store.getChannelMeta(fx.slug), A, approved), true);
    let saved = await clickRow(fx, A, ["use", "manage"]);
    assert.deepEqual(saved.managers, [A]);
    assert.deepEqual(saved.allowedUsers, [A, B], "A stays a named member");
    assert.deepEqual(saved.excludedUsers || [], []);
    assert.deepEqual(Object.keys(lastChange()).sort(), ["managers"], "the audit row names only the managers");

    saved = await clickRow(fx, A, ["use"]);
    assert.deepEqual(saved.managers, []);
    assert.deepEqual(saved.allowedUsers, [A, B], "named members untouched by the untick");
    assert.deepEqual(saved.excludedUsers || [], []);
    assert.deepEqual(Object.keys(lastChange()).sort(), ["managers"]);
  });
}

test("ticking only Use never moves the managers, and an unticked Use still excludes or un-names as before", async () => {
  // Policy approved: B is a manager listed second; a Use untick on A keeps the managers as they are.
  const fx = await fixture("approved", { managers: [A, B] });
  let saved = await clickRow(fx, A, ["manage"]);
  assert.deepEqual(saved.managers, [A, B], "A's Manage box was unchanged, so the managers are not reordered");
  assert.deepEqual(saved.allowedUsers, [B], "the untick takes A off the named members");
  assert.deepEqual(saved.excludedUsers, [A], "and, under a policy that admits A, excludes them");
  assert.deepEqual(Object.keys(lastChange()).sort(), ["allowedUsers", "excludedUsers"]);
  // Re-ticking clears the exclusion; the policy admits A, so A is not named again (by design).
  saved = await clickRow(fx, A, ["use", "manage"]);
  assert.deepEqual(saved.excludedUsers, []);
  assert.deepEqual(saved.allowedUsers, [B]);
  assert.deepEqual(saved.managers, [A, B]);

  // Policy admins: unticking Use on a named member only un-names them (the policy refuses them anyway).
  const fx2 = await fixture("admins");
  saved = await clickRow(fx2, A, []);
  assert.deepEqual(saved.allowedUsers, [B]);
  assert.deepEqual(saved.excludedUsers || [], []);
  assert.deepEqual(saved.managers, []);
  // Ticking it again names them again.
  saved = await clickRow(fx2, A, ["use"]);
  assert.deepEqual(saved.allowedUsers, [B, A]);
});

test("the shared lists helper: an unchanged box leaves its list exactly as stored", () => {
  const meta = { access: "approved", allowedUsers: [A, B], excludedUsers: ["UOTHER"], managers: [B, A] };
  assert.deepEqual(memberAccessLists(meta, A, { use: true, manage: true }, approved), { allowedUsers: [A, B], excludedUsers: ["UOTHER"], managers: [B, A] });
  // An excluded person whose row shows Use unticked: a Manage click leaves the exclusion alone.
  const excluded = { ...meta, allowedUsers: [B], excludedUsers: [A], managers: [] };
  assert.deepEqual(memberAccessLists(excluded, A, { use: false, manage: true }, approved), { allowedUsers: [B], excludedUsers: [A], managers: [A] });
  // Locked: ticking Use on a named member that is excluded keeps the name and clears the exclusion.
  const lockedOdd = { access: "none", allowedUsers: [A], excludedUsers: [A], managers: [] };
  assert.deepEqual(memberAccessLists(lockedOdd, A, { use: true }, approved), { allowedUsers: [A], excludedUsers: [], managers: [] });
  // A name that admits nobody (not a user any more) is still taken off by an unticked Use.
  assert.deepEqual(memberAccessLists({ access: "approved", allowedUsers: ["USTRANGER", B] }, "USTRANGER", { use: false }, {}).allowedUsers, [B]);
});
