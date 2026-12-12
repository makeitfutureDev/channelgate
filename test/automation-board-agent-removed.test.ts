// The Automations board in a conversation the agent was removed from. The conversation's member
// list can no longer be read, so the Activity rule never admits it; the board still shows each
// viewer the schedules THEIR account created there (while the gateway's own stored rule admits that
// account), under "Not delivered", read only, with no run text or thread, and every action on it
// is refused by the endpoints. Nobody else sees them; the admin console and a conversation the
// agent is in are unchanged. Run on every chat system, through the real Activity routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Json = Record<string, any>;
const load = (name: string): Promise<Json> => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta, patchChannelMeta } = await load("../src/config/store.js");
const schedules = await load("../src/config/schedules.js");
const runs = await load("../src/gateway/schedule-runs.js");
const scheduler = await load("../src/gateway/scheduler.js");
const view = await load("../src/gateway/automations-view.js");
const { conversationViewers, forgetListMemberships } = await load("../src/gateway/dashboard-viewers.ts");
const { agentRemovedPatch, agentPresentPatch, conversationClosedPatch, agentRemovedFrom } = await load("../src/gateway/conversation-presence.ts");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");

const ROLES = ["owner", "other", "outsider", "admin"] as const;
type Role = typeof ROLES[number];
type System = { platform: string; present: string; removed: string; accounts: Record<Role, string> };
const SYSTEMS: System[] = [
  { platform: "slack", present: "GARPRESENT", removed: "GARREMOVED", accounts: { owner: "U_AROWN", other: "U_AROTH", outsider: "U_AROUT", admin: "U_ARADM" } },
  { platform: "googlechat", present: "gchat:spaces/ARPRESENT", removed: "gchat:spaces/ARREMOVED", accounts: { owner: "users/AROWN", other: "users/AROTH", outsider: "users/AROUT", admin: "users/ARADM" } },
  { platform: "msteams", present: "teams:19:arpresent@thread.tacv2", removed: "teams:19:arremoved@thread.tacv2", accounts: { owner: "29:arown", other: "29:aroth", outsider: "29:arout", admin: "29:aradm" } },
];
const SECRET = "Quarterly numbers from the private channel";

async function fixture() {
  for (const table of ["channels", "channel_meta", "schedules", "schedule_runs"]) getDb().exec(`DELETE FROM ${table}`);
  forgetListMemberships();
  const made: Record<string, Json> = {};
  for (const s of SYSTEMS) {
    for (const role of ROLES) await setUser(s.accounts[role], { approved: true, isAdmin: role === "admin", platform: s.platform, name: `${s.platform} ${role}`, activityIdentities: [] });
    for (const [channel, kind] of [[s.present, "present"], [s.removed, "removed"]]) {
      await upsertChannelEntry(channel, s.platform === "slack" ? { name: `ar-${kind}`, type: "private" } : { name: `ar-${kind}`, type: "channel", platform: s.platform });
      const entry = await getChannelEntry(channel);
      await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
      const add = (createdBy: string, description: string) => schedules.addSchedule({ channelId: channel, slug: entry.slug, cron: "0 9 * * 1-5", prompt: `Do ${description}`, description, createdBy });
      made[`${s.platform}:${kind}:owner`] = add(s.accounts.owner, `${s.platform} ${kind} by owner`);
      made[`${s.platform}:${kind}:other`] = add(s.accounts.other, `${s.platform} ${kind} by other`);
      if (kind === "removed") {
        // A run before the agent left: its text and thread stay in the conversation.
        const before = runs.createScheduleRun(made[`${s.platform}:${kind}:owner`]);
        runs.updateScheduleRun(before.id, { status: "succeeded", deliveryStatus: "delivered", summary: SECRET, thread: "1764000000.000100", completedAt: new Date().toISOString() });
        await patchChannelMeta(entry.slug, agentRemovedPatch());
        // Its next fire meets the removal: the scheduler pauses it and runs nothing.
        for (const who of ["owner", "other"]) {
          await scheduler.runSchedule(schedules.getSchedules().find((x: Json) => x.id === made[`${s.platform}:${kind}:${who}`].id), { runner: async () => { throw new Error("must not run"); } });
        }
      }
    }
  }
  return made;
}

test("the board shows a removed agent's conversation only to the creator of each schedule, read only, and the endpoints refuse it", { timeout: 60_000 }, async (t) => {
  const made = await fixture();
  // Every chat system's member list: the owner, the other member and the admin, never the outsider.
  const members = (s: System) => [s.accounts.owner, s.accounts.other, s.accounts.admin];
  const connectors: Record<string, Json> = {};
  for (const s of SYSTEMS.slice(1)) {
    connectors[s.platform] = { platform: s.platform, ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => members(s).map((id) => ({ id })) } };
    registerTransport(s.platform, { getConnector: () => connectors[s.platform] });
  }
  t.after(() => { for (const s of SYSTEMS.slice(1)) unregisterTransport(s.platform); });
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: { members: async ({ channel }: Json) => ({ members: [SYSTEMS[0].present, SYSTEMS[0].removed].includes(channel) ? members(SYSTEMS[0]) : [] }) } };
  let base = "";
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base,
    connectionFor: (platform: string) => (connectors[platform] ? { client: connectors[platform] } : null),
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }) }));
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const request = (url: string, init: Json = {}) => fetch(base + url, { ...init, redirect: "manual" });
  const login = async (id: string, platform: string) => {
    const grant = createActivityGrantUrl({ baseUrl: base, ownerId: id, teamId: platform === "slack" ? "T_WORK" : accountBinding(platform) });
    const exchanged = await request("/activity/exchange", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(grant).hash.slice(1) }) });
    assert.equal(exchanged.status, 200, `${id} signs in`);
    const { url } = await exchanged.json(), cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
    const html = await (await request(url, { headers: { cookie } })).text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    assert.ok(csrf, `${id} has a page`);
    return { url, headers: { cookie }, post: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf } };
  };

  for (const s of SYSTEMS) {
    const sessions = Object.fromEntries(await Promise.all(ROLES.map(async (role) => [role, await login(s.accounts[role], s.platform)])));
    const board = async (role: Role): Promise<Json[]> => {
      const response = await request(`${sessions[role].url}/api/automations/board`, { headers: sessions[role].headers });
      assert.equal(response.status, 200, `${s.platform} ${role} board`);
      return (await response.json()).automations.filter((a: Json) => [s.present, s.removed].includes(a.channelId));
    };
    const titles = (items: Json[]) => items.map((a) => a.title).sort();

    // The creator sees their own schedule there, and only that one of the conversation.
    const owner = await board("owner");
    assert.deepEqual(titles(owner), [`${s.platform} present by other`, `${s.platform} present by owner`, `${s.platform} removed by owner`], s.platform);
    const held = owner.find((a) => a.channelId === s.removed)!;
    assert.equal(held.agentAbsent, true, s.platform);
    assert.deepEqual([held.canEdit, held.canDelete, held.canRunNow, held.canAcknowledge, held.canEditRoi], [false, false, false, false, false], s.platform);
    assert.equal(held.group, "not-delivered", s.platform);
    assert.equal(held.problem.key, "undeliverable", s.platform);
    assert.match(held.problem.message, /bot was removed/);
    assert.equal(held.fix[0].title.startsWith("Add "), true, s.platform);
    assert.equal(held.instructions, `Do ${s.platform} removed by owner`, "its own prompt");
    assert.equal(held.mine, true);
    // Nothing its runs left in the conversation: no run text, no thread, no link.
    assert.equal(JSON.stringify(held).includes(SECRET), false, s.platform);
    assert.equal(held.lastRun?.thread ?? null, null); assert.equal(held.lastRun?.url, undefined);

    // A conversation the agent is in is unchanged: the owner edits their own, reads the other's.
    const mine = owner.find((a) => a.id === made[`${s.platform}:present:owner`].id)!;
    const theirs = owner.find((a) => a.id === made[`${s.platform}:present:other`].id)!;
    assert.deepEqual([mine.canEdit, mine.canRunNow, mine.agentAbsent], [true, true, undefined], s.platform);
    assert.deepEqual([theirs.canEdit, theirs.canRunNow, theirs.agentAbsent], [false, false, undefined], s.platform);

    // Another member sees their own schedule there, never the owner's.
    assert.deepEqual(titles((await board("other")).filter((a) => a.channelId === s.removed)), [`${s.platform} removed by other`], s.platform);
    // Someone outside the conversation sees nothing of either; an admin's Activity board shows
    // only what the admin created, which is nothing here.
    assert.deepEqual(titles(await board("outsider")), [], s.platform);
    assert.deepEqual(titles((await board("admin")).filter((a) => a.channelId === s.removed)), [], s.platform);

    // Every endpoint that opens the conversation refuses, whatever the page sends.
    const id = made[`${s.platform}:removed:owner`].id;
    const path = `${sessions.owner.url}/api/automations/${encodeURIComponent(s.removed)}/${id}`;
    for (const [action, body] of [["run", {}], ["update", { enabled: false }], ["update", { description: "renamed" }], ["acknowledge", {}], ["roi", { minutesSaved: 5 }], ["delete", {}]] as [string, Json][]) {
      const response = await request(`${path}/${action}`, { method: "POST", headers: sessions.owner.post, body: JSON.stringify(body) });
      assert.equal(response.status, 403, `${s.platform} ${action}`);
    }
    assert.equal((await request(`${path}/runs`, { headers: sessions.owner.headers })).status, 403, `${s.platform} runs`);
    assert.equal((await request(`${sessions.owner.url}/api/automations/${encodeURIComponent(s.removed)}`, { headers: sessions.owner.headers })).status, 403);
    const stored = schedules.getSchedules().find((x: Json) => x.id === id);
    assert.deepEqual([stored.enabled !== false, stored.description, stored.roiMinutes], [true, `${s.platform} removed by owner`, 0], `${s.platform} unchanged`);

    // The admin console is unchanged: every schedule of the conversation, editable, no hold.
    const console = (await view.automationBoard(view.ADMIN_CONSOLE_ACCESS, "", { adminConsole: true })).automations.filter((a: Json) => a.channelId === s.removed);
    assert.deepEqual(titles(console), [`${s.platform} removed by other`, `${s.platform} removed by owner`]);
    assert.ok(console.every((a: Json) => a.canEdit && a.canRunNow && a.agentAbsent === undefined && a.group === "not-delivered"));
  }

  // The agent is back: the board and the endpoints are what they were.
  for (const s of SYSTEMS) await patchChannelMeta((await getChannelEntry(s.removed)).slug, agentPresentPatch());
  forgetListMemberships();
  for (const s of SYSTEMS) {
    const owner = await login(s.accounts.owner, s.platform);
    const items = (await (await request(`${owner.url}/api/automations/board`, { headers: owner.headers })).json()).automations.filter((a: Json) => a.channelId === s.removed);
    assert.deepEqual(items.map((a: Json) => [a.title, a.canEdit, a.agentAbsent]).sort(), [[`${s.platform} removed by other`, false, undefined], [`${s.platform} removed by owner`, true, undefined]], s.platform);
    const id = made[`${s.platform}:removed:owner`].id;
    assert.equal((await request(`${owner.url}/api/automations/${encodeURIComponent(s.removed)}/${id}/runs`, { headers: owner.headers })).status, 200, s.platform);
  }
});

test("the stored rule decides who may see their own schedule there: approval, the access policy, exclusions; a closed conversation is not a removed agent", async () => {
  getDb().exec("DELETE FROM channels; DELETE FROM channel_meta; DELETE FROM schedules; DELETE FROM schedule_runs");
  await setUser("U_ARSOLO", { approved: true, isAdmin: false, name: "Solo" });
  await setUser("U_ARGONE", { approved: false, isAdmin: false, name: "Gone" });
  const entry = await upsertChannelEntry("GARRULE", { name: "ar-rule", type: "private" });
  await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
  await patchChannelMeta(entry.slug, agentRemovedPatch());
  const solo = schedules.addSchedule({ channelId: "GARRULE", slug: entry.slug, cron: "0 9 * * *", prompt: "p", description: "Solo's task", createdBy: "U_ARSOLO" });
  schedules.addSchedule({ channelId: "GARRULE", slug: entry.slug, cron: "0 9 * * *", prompt: "p", description: "Host task", createdBy: "U_ARSOLO", sudo: true });
  schedules.addSchedule({ channelId: "GARRULE", slug: entry.slug, cron: "0 9 * * *", prompt: "p", description: "Gone's task", createdBy: "U_ARGONE" });
  await scheduler.runSchedule(solo, { runner: async () => { throw new Error("must not run"); } });
  // The dashboard's own rule refuses the conversation (the agent is gone); nothing else is asked of it.
  const accessOf = (user: Json) => ({ user, allows: async () => false });
  const seen = async (userId: string, user: Json) => (await view.automationBoard(accessOf(user), userId, { botName: "ChannelGate" })).automations.map((a: Json) => a.title).sort();

  assert.deepEqual(await seen("U_ARSOLO", { approved: true }), ["Solo's task"], "never a host-access row for a member");
  const item = (await view.automationBoard(accessOf({ approved: true }), "U_ARSOLO", { botName: "ChannelGate" })).automations[0];
  assert.equal(item.fix[0].copy, "/invite @ChannelGate");
  assert.equal(item.conversation, "#ar-rule");
  assert.deepEqual(await seen("U_ARGONE", { approved: false }), [], "an account no longer approved sees nothing");
  await saveChannelMeta(entry.slug, { access: "admins", isDM: false });
  assert.deepEqual(await seen("U_ARSOLO", { approved: true }), [], "a conversation narrowed to admins");
  await saveChannelMeta(entry.slug, { access: "approved", isDM: false, excludedUsers: ["U_ARSOLO"] });
  assert.deepEqual(await seen("U_ARSOLO", { approved: true }), [], "an excluded member");
  await saveChannelMeta(entry.slug, { access: "approved", isDM: false, excludedUsers: [] });
  assert.deepEqual(await seen("U_ARSOLO", { approved: true }), ["Solo's task"]);

  // Archived by its chat system (the agent still in it): not a removed agent, nothing shown.
  await patchChannelMeta(entry.slug, { ...agentPresentPatch(), ...conversationClosedPatch() });
  assert.deepEqual(await seen("U_ARSOLO", { approved: true }), []);
  // A record archived before the reason was stored, saying the agent is absent, counts.
  assert.equal(agentRemovedFrom({ archived: true, botMembership: "absent" }), true);
  assert.equal(agentRemovedFrom({ archived: true, archivedReason: "conversation_archived", botMembership: "absent" }), false);
  assert.equal(agentRemovedFrom({ archived: false, botMembership: "absent" }), false);
  assert.equal(agentRemovedFrom(null), false);

  // The viewer seam itself: the signed-in account, or null.
  await patchChannelMeta(entry.slug, agentRemovedPatch());
  const who = await conversationViewers(accessOf({ approved: true }), "U_ARSOLO");
  assert.equal((await who.agentRemoved({ ...(await getChannelEntry("GARRULE")), channelId: "GARRULE" }))?.userId, "U_ARSOLO");
  assert.equal(await who.agentRemoved({ channelId: "GARRULE" }), null, "no stored record");
  await patchChannelMeta(entry.slug, agentPresentPatch());
  assert.equal(await who.agentRemoved({ ...(await getChannelEntry("GARRULE")), channelId: "GARRULE" }), null, "the agent is in it: the ordinary rule decides");
});
