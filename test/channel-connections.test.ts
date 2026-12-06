// Who may change a conversation's shared connections — its Composio account (`composio-agent`)
// and its Make toolbox (src/gateway/channel-connections.ts) — asked the same way on every surface:
// Slack's Settings forms, the Microsoft Teams and Google Chat settings cards (one shared page) and
// the private browser settings. A member is refused, and so is an approved user the conversation
// names without making them a manager; a manager and an admin are not; a person's own account
// stays theirs. There is one kind of user: a person who is not approved is admitted nowhere,
// listed or not, so every door refuses them before the question of connections arises.
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { saveSettingsForm, removeSettingsForm, channelSettingsEditOptions } = await load("../src/slack/app.js");
const { buildChannelSettingsView, parseActionValue } = await load("../src/slack/channel-settings.js");
const { renderCatalogPage, handleCatalogAction } = await load("../src/platforms/conversation-settings/catalog.ts");
const { createConversationSettingsGrantUrl, createConversationSettingsRouter, resetConversationSettingsStateForTests } = await load("../src/web/conversation-settings.js");
const { canManageChannelConnections, assertCanManageChannelConnections, CHANNEL_CONNECTIONS_REFUSAL } = await import("../src/gateway/channel-connections.ts");
const { isAuthorized } = await load("../src/gateway/modes.js");

const REFUSED = /Only this conversation's managers or an admin can change its shared connections/;
const MAKE_URL = "https://eu1.make.com/mcp/server/shared-1";
type Role = "admin" | "manager" | "member" | "named";
type Person = Role | "unapproved";
type Access = "approved" | "admins";
const ROLES: Role[] = ["admin", "manager", "member", "named"];
const MAY: Record<Role, boolean> = { admin: true, manager: true, member: false, named: false };
const ACCESS: Access[] = ["approved", "admins"];
// Who the conversation admits. Open to approved users: all four. Admins only: the admin and the
// two people it names (the manager and the named member); the approved member it does not name
// is not let in, so no door is theirs to try.
const admitted = (access: Access): Role[] => ROLES.filter((role) => access === "approved" || role !== "member");
const refusedRoles = (access: Access): Role[] => admitted(access).filter((role) => !MAY[role]);

// One conversation managed by a named list, and its people: an admin, a listed manager, an
// approved member who is not listed anywhere, an approved user on the named-member list who is
// not a manager, and a person who is not approved but whom an earlier build left on that list
// (today's write refuses to add one; a stored entry admits nobody).
let counter = 0;
async function conversation(prefix: string, platform: string, access: Access = "approved") {
  const n = ++counter;
  const channelId = `${prefix}conn-${n}`;
  const people: Record<Person, string> = { admin: `${prefix}admin-${n}`, manager: `${prefix}manager-${n}`, member: `${prefix}member-${n}`, named: `${prefix}named-${n}`, unapproved: `${prefix}unapproved-${n}` };
  const entry = await store.upsertChannelEntry(channelId, { name: `conn-${n}`, platform, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform, type: "channel", isDM: false }),
    access, manageAccess: "custom", managers: [people.manager], allowedUsers: [people.manager, people.named, people.unapproved] });
  await store.setUser(people.admin, { name: "Admin", approved: true, isAdmin: true });
  await store.setUser(people.manager, { name: "Manager", approved: true, isAdmin: false });
  await store.setUser(people.member, { name: "Member", approved: true, isAdmin: false });
  await store.setUser(people.named, { name: "Named member", approved: true, isAdmin: false });
  await store.setUser(people.unapproved, { name: "Not a user", approved: false, isAdmin: false });
  const meta = () => store.getChannelMeta(entry.slug);
  const roles = async (role: Person) => ({ userIsAdmin: await store.isAdmin(people[role]), userIsApproved: await store.isApproved(people[role]) });
  // The fixture is what it claims: the conversation's own rule admits exactly these people.
  for (const role of [...ROLES, "unapproved"] as Person[]) {
    const { userIsAdmin, userIsApproved } = await roles(role);
    assert.equal(isAuthorized(await meta(), people[role], false, { isAdminUser: userIsAdmin, isApprovedUser: userIsApproved }), role !== "unapproved" && admitted(access).includes(role as Role), `${access}: ${role} admitted`);
  }
  return { channelId, entry, people, meta, roles, access };
}

test("the rule: admins, the conversation's managers and a direct message's owner; nobody else", () => {
  const custom = { manageAccess: "custom", managers: ["U_MANAGER"] };
  assert.equal(canManageChannelConnections(custom, { authorId: "U_ADMIN", isAdminUser: true, isApprovedUser: true }), true);
  assert.equal(canManageChannelConnections(custom, { authorId: "U_MANAGER", isApprovedUser: true }), true);
  assert.equal(canManageChannelConnections(custom, { authorId: "U_MEMBER", isApprovedUser: true }), false);
  // Being named a member of the conversation (admitted to it) is not managing it.
  for (const access of ["approved", "admins", "none"]) {
    const naming = { ...custom, access, allowedUsers: ["U_NAMED"] };
    assert.equal(canManageChannelConnections(naming, { authorId: "U_NAMED", isApprovedUser: true }), false, `named member, access ${access}`);
  }
  assert.equal(canManageChannelConnections(custom, { authorId: "U_UNAPPROVED", isApprovedUser: false }), false);
  // Managed by admins (the fallback for a record without the field): only an admin.
  for (const meta of [{ manageAccess: "admins" }, {}, null, undefined]) {
    assert.equal(canManageChannelConnections(meta, { authorId: "U_MEMBER", isApprovedUser: true }), false);
    assert.equal(canManageChannelConnections(meta, { authorId: "U_ADMIN", isAdminUser: true }), true);
  }
  // Managed by its members: an approved member is a manager; a person who is not approved is
  // not, even when a stored list still names them.
  assert.equal(canManageChannelConnections({ manageAccess: "members" }, { authorId: "U_MEMBER", isApprovedUser: true }), true);
  const stillListed = { manageAccess: "members", allowedUsers: ["U_UNAPPROVED"] };
  assert.equal(canManageChannelConnections(stillListed, { authorId: "U_UNAPPROVED", isApprovedUser: false }), false);
  // A direct message is its owner's: they may, whatever the stored manager policy; nobody else.
  for (const dm of [{ isDM: true, dmUserId: "U_OWNER", manageAccess: "admins" }, { type: "im", dmUserId: "U_OWNER" }]) {
    assert.equal(canManageChannelConnections(dm, { authorId: "U_OWNER", isApprovedUser: true }), true);
    assert.equal(canManageChannelConnections(dm, { authorId: "U_OTHER", isApprovedUser: true }), false);
  }
  assert.equal(canManageChannelConnections({ isDM: true, dmUserId: "" }, { authorId: "", isApprovedUser: true }), false, "no author, no authority");
  assert.equal(canManageChannelConnections({ isDM: false, dmUserId: "U_OWNER" }, { authorId: "U_OWNER", isApprovedUser: true }), false, "a stored peer id means nothing outside a direct message");
  assert.throws(() => assertCanManageChannelConnections(custom, { authorId: "U_MEMBER", isApprovedUser: true }), REFUSED);
  assert.doesNotThrow(() => assertCanManageChannelConnections(custom, { authorId: "U_MANAGER", isApprovedUser: true }));
  assert.match(CHANNEL_CONNECTIONS_REFUSAL, /Your own account is yours to change under You/);
});

for (const access of ACCESS) test(`Slack Settings (${access === "approved" ? "open to approved users" : "admins only, with named members"}): only a manager or an admin is offered, and may use, the shared connection forms`, async () => {
  const c = await conversation("C_", "slack", access);
  const ctxFor = async (role: Person) => ({ entry: c.entry, meta: await c.meta(), clicker: c.people[role], ...(await c.roles(role)) });
  const forms = (view: any) => JSON.stringify(view.blocks).match(/cg_channel_settings_form_open/g)?.length || 0;
  const offered = async (role: Role) => {
    const ctx = await ctxFor(role);
    const options = channelSettingsEditOptions(ctx.meta, ctx.userIsAdmin, { authorId: ctx.clicker, isApprovedUser: ctx.userIsApproved });
    const view = buildChannelSettingsView({}, { channelId: c.channelId, slug: c.entry.slug, ownerId: ctx.clicker, tab: "mcp" }, { tab: "mcp", ...options });
    const open = view.blocks.flatMap((block: any) => [block.accessory, ...(block.elements || [])]).filter((element: any) => element?.action_id === "cg_channel_settings_form_open")
      .map((element: any) => parseActionValue(element.value).f);
    return { options, open, text: JSON.stringify(view.blocks), count: forms(view) };
  };
  const refused = refusedRoles(access);
  assert.ok(refused.includes("named"), "the named member who is not a manager is in every matrix");

  for (const role of admitted(access)) {
    const shown = await offered(role);
    assert.equal(shown.options.canManageConnections, MAY[role], `${role}: canManageConnections`);
    assert.equal(shown.open.includes("composio:c"), MAY[role], `${role}: Composio control`);
    assert.equal(shown.open.includes("make:c"), MAY[role], `${role}: Make toolbox control`);
    assert.equal(/Managers change the shared Composio account and the Make toolbox/.test(shown.text), !MAY[role], `${role}: the lock line`);
  }

  // The handlers ask again, whatever the view offered: set, replace and clear.
  for (const role of refused) {
    await assert.rejects(saveSettingsForm("composio:c", { label: "Mine", token: `ck_${role}_secret_123456` }, await ctxFor(role)), REFUSED, `${role} cannot set the shared Composio account`);
    await assert.rejects(saveSettingsForm("make:c", { url: MAKE_URL, token: `mk_${role}_secret_123456` }, await ctxFor(role)), REFUSED, `${role} cannot set the Make toolbox`);
    await assert.rejects(removeSettingsForm("composio:c", await ctxFor(role)), REFUSED);
    await assert.rejects(removeSettingsForm("make:c", await ctxFor(role)), REFUSED);
  }
  // A person who is not approved never reaches these forms (Settings does not open for them); a
  // forged submission is refused all the same.
  await assert.rejects(saveSettingsForm("composio:c", { label: "Mine", token: "ck_unapproved_secret_123456" }, await ctxFor("unapproved")), REFUSED);
  await assert.rejects(removeSettingsForm("make:c", await ctxFor("unapproved")), REFUSED);
  assert.equal((await c.meta()).composioToken || "", "");
  assert.equal((await c.meta()).makeToolboxKey || "", "");

  for (const role of ["manager", "admin"] as Role[]) {
    assert.match((await saveSettingsForm("composio:c", { label: role, token: `ck_${role}_secret_123456` }, await ctxFor(role))).notice, /Saved the channel's Composio account/);
    assert.equal((await c.meta()).composioToken, `ck_${role}_secret_123456`);
    assert.match((await saveSettingsForm("make:c", { url: MAKE_URL, token: `mk_${role}_secret_123456` }, await ctxFor(role))).notice, /Saved the Make toolbox/);
    assert.equal((await c.meta()).makeToolboxKey, `mk_${role}_secret_123456`);
    // Neither the named member nor a person who is not approved can clear what the manager set.
    await assert.rejects(removeSettingsForm("composio:c", await ctxFor("named")), REFUSED);
    await assert.rejects(removeSettingsForm("make:c", await ctxFor("unapproved")), REFUSED);
    assert.equal((await c.meta()).composioToken, `ck_${role}_secret_123456`);
    assert.match(await removeSettingsForm("composio:c", await ctxFor(role)), /Removed the channel's Composio token/);
    assert.match(await removeSettingsForm("make:c", await ctxFor(role)), /Removed the channel's Make MCP connection/);
    assert.equal((await c.meta()).composioToken, "");
    assert.equal((await c.meta()).makeToolboxUrl, "");
  }

  // A person's OWN account is theirs, and never lands on the conversation.
  for (const role of refused) {
    assert.match((await saveSettingsForm("composio:p", { label: "Me", token: `ck_own_${role}_123456` }, await ctxFor(role))).notice, /Saved your Composio account/);
    assert.equal((await store.getUser(c.people[role])).composioToken, `ck_own_${role}_123456`);
    assert.match(await removeSettingsForm("composio:p", await ctxFor(role)), /Removed your Composio account/);
    assert.equal((await store.getUser(c.people[role])).composioToken, "");
  }
  assert.equal((await c.meta()).composioToken, "");

  // A manager who is taken off the list is refused at the next save, with the roles of that
  // moment. They stay a named member, so this is the same refusal the named member gets.
  await store.patchChannelMeta(c.entry.slug, { managers: [] });
  await assert.rejects(saveSettingsForm("composio:c", { label: "late", token: "ck_former_manager_123456" }, await ctxFor("manager")), REFUSED);
  assert.equal((await c.meta()).composioToken, "");
});

// The Microsoft Teams and Google Chat settings cards are one shared page; the same matrix runs
// for a conversation of each.
const ui = {
  text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text }),
  input: (id: string, label: string, value: string) => ({ type: "Input.Text", id, label, value }),
  choice: (id: string, label: string, value: string, choices: unknown[]) => ({ type: "Input.ChoiceSet", id, label, value, choices }),
  execute: (title: string, action: string, data = {}, associatedInputs?: string) => ({ title, action, data, associatedInputs }),
  buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
};
for (const [label, prefix, platform] of [["Microsoft Teams", "teams:19:", "msteams"], ["Google Chat", "gchat:spaces/", "googlechat"]]) for (const access of ACCESS) {
  test(`${label} settings (${access === "approved" ? "open to approved users" : "admins only, with named members"}): only a manager or an admin is offered, and may use, the shared connection controls`, async () => {
    const c = await conversation(prefix, platform, access);
    const refused = refusedRoles(access);
    // The settings context as the surface builds it: the owner is fixed, and `authorize()` reads
    // the stored record and the person's current roles again before every render and write.
    const ctxFor = async (role: Person) => {
      const ownerId = c.people[role];
      const ctx: any = { entry: c.entry, ownerId, channelId: c.channelId, state: {}, isShared: false, publicCredentials: false };
      ctx.authorize = async () => Object.assign(ctx, { meta: await c.meta(), ...(await c.roles(role)) });
      ctx.patch = async (updater: (stored: unknown, fresh: unknown) => unknown) => { const fresh = await ctx.authorize(); ctx.meta = await store.patchChannelMeta(c.entry.slug, (stored: unknown) => updater(stored, fresh)); return ctx.meta; };
      await ctx.authorize();
      return ctx;
    };
    const card = async (role: Role) => JSON.stringify(await renderCatalogPage("mcp", await ctxFor(role), ui));
    await store.patchChannelMeta(c.entry.slug, { composioToken: "ck_existing_shared_123456", makeToolboxUrl: MAKE_URL, makeToolboxKey: "mk_existing_shared_123456" });

    for (const role of admitted(access)) {
      const text = await card(role);
      assert.equal(text.includes('"id":"composioToken"'), MAY[role], `${role}: Composio token input`);
      assert.equal(text.includes('"id":"makeToolboxKey"'), MAY[role], `${role}: Make token input`);
      assert.equal(text.includes("settings.connections.save"), MAY[role], `${role}: Save connections`);
      assert.equal(text.includes("settings.connections.remove"), MAY[role], `${role}: Disconnect buttons`);
      assert.equal(REFUSED.test(text), !MAY[role], `${role}: the lock line`);
      assert.ok(text.includes("Composio"), "everyone still sees whether a connection is configured");
      assert.ok(!text.includes("ck_existing_shared_123456") && !text.includes("mk_existing_shared_123456"), "never a stored value");
      // Their own connection is offered to everyone.
      assert.ok(text.includes("settings.personal.save"), `${role}: own connection`);
    }

    for (const role of [...refused, "unapproved"] as Person[]) {
      await assert.rejects(handleCatalogAction("settings.connections.save", { composioToken: `ck_${role}_secret_123456`, makeToolboxUrl: MAKE_URL, makeToolboxKey: `mk_${role}_secret_123456` }, await ctxFor(role), ui), REFUSED);
      for (const connection of ["composio", "make"]) await assert.rejects(handleCatalogAction("settings.connections.remove", { connection }, await ctxFor(role), ui), REFUSED);
      // Claims in the submitted data are never authority.
      await assert.rejects(handleCatalogAction("settings.connections.save", { composioToken: "ck_forged_secret_123456", userIsAdmin: true, ownerId: c.people.admin, manageAccess: "members" }, await ctxFor(role), ui), REFUSED);
    }
    assert.equal((await c.meta()).composioToken, "ck_existing_shared_123456");
    assert.equal((await c.meta()).makeToolboxKey, "mk_existing_shared_123456");

    for (const role of ["manager", "admin"] as Role[]) {
      await handleCatalogAction("settings.connections.save", { composioToken: `ck_${role}_secret_123456`, makeToolboxUrl: MAKE_URL, makeToolboxKey: `mk_${role}_secret_123456` }, await ctxFor(role), ui);
      assert.equal((await c.meta()).composioToken, `ck_${role}_secret_123456`);
      assert.equal((await c.meta()).makeToolboxKey, `mk_${role}_secret_123456`);
      await handleCatalogAction("settings.connections.remove", { connection: "make" }, await ctxFor(role), ui);
      assert.equal((await c.meta()).makeToolboxUrl, "");
      await store.patchChannelMeta(c.entry.slug, { makeToolboxUrl: MAKE_URL, makeToolboxKey: "mk_existing_shared_123456" });
    }

    // A person's own connection is theirs to set and clear.
    for (const role of refused) {
      await handleCatalogAction("settings.personal.save", { personalComposioToken: `ck_own_${role}_123456` }, await ctxFor(role), ui);
      assert.equal((await store.getUser(c.people[role])).composioToken, `ck_own_${role}_123456`);
      await handleCatalogAction("settings.personal.remove", { connection: "composio" }, await ctxFor(role), ui);
      assert.equal((await store.getUser(c.people[role])).composioToken, "");
    }

    // The write asks again with the roles of that moment: a manager removed from the list while
    // their card is open is refused when it is submitted, and nothing changes.
    const stale = await ctxFor("manager");
    const before = (await c.meta()).composioToken;
    const realAuthorize = stale.authorize;
    let calls = 0;
    stale.authorize = async () => { if (++calls === 2) await store.patchChannelMeta(c.entry.slug, { managers: [] }); return realAuthorize(); };
    await assert.rejects(handleCatalogAction("settings.connections.save", { composioToken: "ck_raced_secret_123456" }, stale, ui), REFUSED);
    assert.equal((await c.meta()).composioToken, before);
  });
}

for (const access of ACCESS) test(`private browser settings (${access === "approved" ? "open to approved users" : "admins only, with named members"}): the shared connection form and Disconnect buttons follow the same rule`, async (t) => {
  resetConversationSettingsStateForTests();
  t.after(resetConversationSettingsStateForTests);
  const c = await conversation("gchat:spaces/web-", "googlechat", access);
  await store.patchChannelMeta(c.entry.slug, { composioToken: "ck_existing_shared_123456", makeToolboxUrl: MAKE_URL, makeToolboxKey: "mk_existing_shared_123456" });
  const app = express();
  app.use("/conversation-settings", createConversationSettingsRouter({ authorize: async (grant: any) => ({ entry: c.entry, meta: await c.meta(), userId: grant.ownerId, members: [{ id: grant.ownerId }] }) }));
  const server: any = await new Promise((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = async (role: Role) => {
    const exchange = await fetch(createConversationSettingsGrantUrl({ baseUrl: base, channelId: c.channelId, slug: c.entry.slug, ownerId: c.people[role] }), { redirect: "manual" });
    assert.equal(exchange.status, 303);
    const route = exchange.headers.get("location") || "", cookie = (exchange.headers.get("set-cookie") || "").split(";")[0];
    const page = async () => (await fetch(base + route, { headers: { cookie } })).text();
    const html = await page();
    const csrf = /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] || "";
    const post = (data: Record<string, string>) => fetch(base + route, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...data }) });
    return { html, page, post };
  };

  // A person the conversation does not admit gets no settings page at all: one who is not an
  // approved user, whatever list still names them, and under "admins only" the approved member
  // it does not name.
  for (const person of ["unapproved", ...ROLES.filter((role) => !admitted(access).includes(role))] as Person[]) {
    const closed = await fetch(createConversationSettingsGrantUrl({ baseUrl: base, channelId: c.channelId, slug: c.entry.slug, ownerId: c.people[person] }), { redirect: "manual" });
    assert.equal(closed.status, 403, `${person}: no settings page`);
  }

  for (const role of admitted(access)) {
    const { html } = await open(role);
    assert.equal(html.includes('name="action" value="settings.connections.save"'), MAY[role], `${role}: the shared connection form`);
    assert.equal(html.includes('name="action" value="settings.connections.remove"'), MAY[role], `${role}: Disconnect`);
    assert.equal(/Only this conversation&#39;s managers or an admin can change its shared connections/.test(html), !MAY[role], `${role}: the lock line`);
    assert.ok(html.includes('name="action" value="settings.personal.save"'), `${role}: their own connection`);
    assert.ok(!html.includes("ck_existing_shared_123456"));
  }

  // A hand-built POST from someone who was offered no form is refused and stores nothing.
  for (const role of refusedRoles(access)) {
    const session = await open(role);
    assert.equal((await session.post({ action: "settings.connections.save", composioToken: `ck_${role}_secret_123456` })).status, 303);
    assert.equal((await session.post({ action: "settings.connections.remove", connection: "composio" })).status, 303);
    assert.match(await session.page(), /Not saved\. Only this conversation&#39;s managers or an admin can change its shared connections/);
    assert.equal((await c.meta()).composioToken, "ck_existing_shared_123456");
    // Their own account still saves.
    assert.equal((await session.post({ action: "settings.personal.save", personalComposioToken: `ck_own_${role}_123456` })).status, 303);
    assert.equal((await store.getUser(c.people[role])).composioToken, `ck_own_${role}_123456`);
  }
  for (const role of ["manager", "admin"] as Role[]) {
    const session = await open(role);
    assert.equal((await session.post({ action: "settings.connections.save", composioToken: `ck_${role}_secret_123456` })).status, 303);
    assert.equal((await c.meta()).composioToken, `ck_${role}_secret_123456`);
    assert.match(await session.page(), /Saved\. Credential values remain hidden\./);
  }
});
