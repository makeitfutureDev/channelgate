// Who may see and act on which conversation and thread on the Activity page, for every chat
// system and every kind of viewer: the thread's starter, another member of the conversation, an
// approved account that is not a member, the starter's account on another chat system linked by an
// administrator, an account whose link was revoked, an organization admin, and a `/sudo` thread
// (hidden from everyone but an admin). Conversations that are archived or that the bot left are
// never listed. The whole table is recorded once and must stay identical: it is the guard of the
// one access rule per conversation (src/web/activity.js conversationAccess, the conversation
// surface's activityAccess).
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
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { indexSlackThread, recordSlackThreadParticipation } = await load("../src/gateway/slack-threads.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { setThreadSudo } = await load("../src/gateway/thread-engine.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");

const ROLES = ["owner", "member", "nonMember", "linked", "revoked", "admin"] as const;
type Role = typeof ROLES[number];
type System = { platform: string; channel: string; archived: string; left: string; thread: string; sudo: string; accounts: Record<Role, { id: string; platform: string }> };

// Slack's conversations are private, so a member is one Slack lists (an admin too); the other two
// chat systems ask their roster. A linked or revoked viewer signs in on another chat system.
const SYSTEMS: System[] = [
  { platform: "slack", channel: "G_MATRIX", archived: "C_MATRIXARCH", left: "C_MATRIXLEFT", thread: "100.000001", sudo: "100.000002",
    accounts: { owner: { id: "U_MXOWN", platform: "slack" }, member: { id: "U_MXMEM", platform: "slack" }, nonMember: { id: "U_MXNON", platform: "slack" },
      linked: { id: "29:mxslacklink", platform: "msteams" }, revoked: { id: "29:mxslackrevoked", platform: "msteams" }, admin: { id: "U_MXADM", platform: "slack" } } },
  { platform: "googlechat", channel: "gchat:spaces/MATRIX", archived: "gchat:spaces/MATRIXARCH", left: "gchat:spaces/MATRIXLEFT", thread: "spaces/MATRIX/threads/T1", sudo: "spaces/MATRIX/threads/T2",
    accounts: { owner: { id: "users/MXOWN", platform: "googlechat" }, member: { id: "users/MXMEM", platform: "googlechat" }, nonMember: { id: "users/MXNON", platform: "googlechat" },
      linked: { id: "U_MXGLINK", platform: "slack" }, revoked: { id: "U_MXGREV", platform: "slack" }, admin: { id: "users/MXADM", platform: "googlechat" } } },
  { platform: "msteams", channel: "teams:19:matrix@thread.tacv2", archived: "teams:19:matrixarch@thread.tacv2", left: "teams:19:matrixleft@thread.tacv2", thread: "1700000000001", sudo: "1700000000002",
    accounts: { owner: { id: "29:mxown", platform: "msteams" }, member: { id: "29:mxmem", platform: "msteams" }, nonMember: { id: "29:mxnon", platform: "msteams" },
      linked: { id: "U_MXTLINK", platform: "slack" }, revoked: { id: "U_MXTREV", platform: "slack" }, admin: { id: "29:mxadm", platform: "msteams" } } },
];
const slackOf = SYSTEMS[0];
// The threads a system's conversations hold, in the order a row lists them.
const threadsOf = (s: System) => [[s.channel, s.thread], [s.channel, s.sudo], [s.archived, s.thread], [s.left, s.thread]];

// What every viewer of every chat system sees and may do, recorded against the access code before
// it became one rule per conversation. `rows`: the fixture threads listed (channel kind:thread);
// `pinned`: the fixture conversations kept among the pinned ones; `open`/`openSudo`: opening the
// thread or the `/sudo` thread; `hide`/`pin`: a per-viewer action on the thread; `channelPin` and
// `openChannel`: the conversation itself.
const SEES = { rows: ["open:thread"], pinned: ["open"], open: 303, openSudo: 403, openArchived: 403, hide: 200, pin: 200, channelPin: 200, channelPinLeft: 403, openChannel: 303 };
const MEMBER = { rows: [], pinned: ["open"], open: 403, openSudo: 403, openArchived: 403, hide: 403, pin: 403, channelPin: 200, channelPinLeft: 403, openChannel: 303 };
const NOTHING = { rows: [], pinned: [], open: 403, openSudo: 403, openArchived: 403, hide: 403, pin: 403, channelPin: 403, channelPinLeft: 403, openChannel: 404 };
const ADMIN = { ...SEES, rows: ["open:sudo", "open:thread"], openSudo: 303 };
const BY_ROLE: Record<Role, Json> = { owner: SEES, member: MEMBER, nonMember: NOTHING, linked: SEES, revoked: NOTHING, admin: ADMIN };
// A Teams channel's own link is built from an indexed reply-chain link, which this fixture has not.
const EXPECTED: Record<string, Record<Role, Json>> = {
  slack: BY_ROLE,
  googlechat: BY_ROLE,
  msteams: { owner: { ...SEES, openChannel: 404 }, member: { ...MEMBER, openChannel: 404 }, nonMember: NOTHING, linked: { ...SEES, openChannel: 404 }, revoked: NOTHING, admin: { ...ADMIN, openChannel: 404 } },
};

test("Activity access matrix: chat system x viewer is unchanged", { timeout: 60_000 }, async (t) => {
  for (const table of ["platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "slack_thread_participants", "channels", "channel_meta", "thread_overrides"]) getDb().exec(`DELETE FROM ${table}`);
  const rosters = new Map<string, string[]>();
  const connectors: Record<string, Json> = {};
  for (const s of SYSTEMS.slice(1)) {
    rosters.set(s.platform, [s.accounts.owner.id, s.accounts.member.id, s.accounts.admin.id]);
    connectors[s.platform] = { platform: s.platform, ready: () => true, post: async () => ({ messageId: "1" }),
      api: { listMembers: async () => (rosters.get(s.platform) || []).map((id) => ({ id })) } };
    registerTransport(s.platform, { getConnector: () => connectors[s.platform] });
  }
  t.after(() => { for (const s of SYSTEMS.slice(1)) unregisterTransport(s.platform); });

  // Every account: approved on its own chat system; the admins are organization admins.
  const everyone = new Map<string, { platform: string; isAdmin: boolean }>();
  for (const s of SYSTEMS) for (const role of ROLES) everyone.set(s.accounts[role].id, { platform: s.accounts[role].platform, isAdmin: role === "admin" });
  const allChannels = SYSTEMS.flatMap((s) => [s.channel, s.archived, s.left]);
  for (const [id, { platform, isAdmin }] of everyone) {
    await setUser(id, { approved: true, isAdmin, platform, activityIdentities: [], activityPinnedThreads: [], activityPinnedChannels: allChannels });
  }

  // Slack: a private conversation with its starter, a member and the admin; two closed public ones.
  const slackRoots = new Map<string, Json>();
  const slackMembers: Record<string, string[]> = { [slackOf.channel]: [slackOf.accounts.owner.id, slackOf.accounts.member.id, slackOf.accounts.admin.id] };
  for (const s of SYSTEMS) {
    for (const [channel, kind] of [[s.channel, "open"], [s.archived, "archived"], [s.left, "left"]]) {
      await upsertChannelEntry(channel, s.platform === "slack" ? { name: `#${kind}`, type: channel === s.channel ? "private" : "channel" } : { name: kind, type: "channel", platform: s.platform });
      const entry = await getChannelEntry(channel);
      await saveChannelMeta(entry.slug, { access: "approved", isDM: false, ...(kind === "archived" ? { archived: true } : {}), ...(kind === "left" ? { botMembership: "removed" } : {}) });
      const threads = channel === s.channel ? [s.thread, s.sudo] : [s.thread];
      for (const thread of threads) {
        if (s.platform === "slack") {
          const root = { ts: thread, user: s.accounts.owner.id, text: `Matrix ${kind} ${thread}` };
          slackRoots.set(`${channel}:${thread}`, root);
          indexSlackThread({ channelId: channel, slug: entry.slug, root, agentEngaged: true });
          recordSlackThreadParticipation(channel, thread, s.accounts.admin.id, `${thread.split(".")[0]}.000009`);
        } else {
          assert.ok(recordPlatformThreadRequest({ channelId: channel, slug: entry.slug, threadKey: thread, messageId: `${thread}/root`, userId: s.accounts.owner.id, title: `Matrix ${kind}`, opened: true, threaded: true }));
          assert.ok(recordPlatformThreadRequest({ channelId: channel, slug: entry.slug, threadKey: thread, messageId: `${thread}/admin`, userId: s.accounts.admin.id, title: `Matrix ${kind}` }));
        }
      }
      if (channel === s.channel) await setThreadSudo(entry.slug, s.sudo, true);
    }
  }

  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: {
      replies: async ({ channel, ts }: Json) => ({ messages: [slackRoots.get(`${channel}:${ts}`)].filter(Boolean) }),
      members: async ({ channel }: Json) => ({ members: slackMembers[channel] || [] }),
    },
    chat: { getPermalink: async ({ channel, message_ts }: Json) => ({ permalink: `https://example.slack.com/archives/${channel}/p${String(message_ts).replace(".", "")}` }) } };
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

  // The linked viewers: the starter's account on another chat system, linked by an administrator.
  // The revoked ones were linked the same way, signed in, and then lost the link.
  const links: Array<[string, string[]]> = [
    [slackOf.accounts.owner.id, [slackOf.accounts.revoked.id]],
    [SYSTEMS[1].accounts.revoked.id, [SYSTEMS[1].accounts.owner.id]],
    [SYSTEMS[2].accounts.revoked.id, [SYSTEMS[2].accounts.owner.id]],
  ];
  for (const [owner, ids] of links) await setActivityIdentities(owner, ids);
  const sessions = new Map<string, Awaited<ReturnType<typeof login>>>();
  for (const s of SYSTEMS) for (const role of ROLES) sessions.set(`${s.platform}:${role}`, await login(s.accounts[role].id, s.accounts[role].platform));
  for (const [owner] of links) await setActivityIdentities(owner, []);
  await setActivityIdentities(slackOf.accounts.owner.id, [slackOf.accounts.linked.id]);
  await setActivityIdentities(SYSTEMS[1].accounts.linked.id, [SYSTEMS[1].accounts.owner.id]);
  await setActivityIdentities(SYSTEMS[2].accounts.linked.id, [SYSTEMS[2].accounts.owner.id]);

  const kindOf = (s: System, channel: string) => (channel === s.channel ? "open" : channel === s.archived ? "archived" : "left");
  const observed: Record<string, Record<string, Json>> = {};
  for (const s of SYSTEMS) {
    observed[s.platform] = {};
    for (const role of ROLES) {
      const viewer = sessions.get(`${s.platform}:${role}`)!;
      const post = async (path: string, body: Json) => (await request(`${viewer.url}/api/${path}`, { method: "POST", headers: viewer.post, body: JSON.stringify(body) })).status;
      const snapshot = await (await request(`${viewer.url}/api/threads`, { headers: viewer.headers })).json();
      const ours = new Set(threadsOf(s).map(([channel, thread]) => JSON.stringify([channel, thread])));
      const open = async (channel: string, thread: string) => (await request(`${viewer.url}/open/${encodeURIComponent(channel)}/${encodeURIComponent(thread)}`, { headers: viewer.headers })).status;
      const row: Json = {
        rows: snapshot.rows.filter((r: Json) => ours.has(JSON.stringify([r.channelId, r.threadTs])))
          .map((r: Json) => `${kindOf(s, r.channelId)}:${r.threadTs === s.sudo ? "sudo" : "thread"}`).sort(),
        pinned: (snapshot.pinnedChannels || []).map((p: Json) => p.channelId).filter((id: string) => [s.channel, s.archived, s.left].includes(id)).map((id: string) => kindOf(s, id)).sort(),
        open: await open(s.channel, s.thread),
        openSudo: await open(s.channel, s.sudo),
        openArchived: await open(s.archived, s.thread),
        hide: await post("hide", { channelId: s.channel, threadTs: s.thread, hidden: true }),
        pin: await post("pin", { channelId: s.channel, threadTs: s.thread, pinned: true }),
        channelPin: await post("channel-pin", { channelId: s.channel, pinned: true }),
        channelPinLeft: await post("channel-pin", { channelId: s.left, pinned: true }),
        openChannel: (await request(`${viewer.url}/open-channel/${encodeURIComponent(s.channel)}`, { headers: viewer.headers })).status,
      };
      if (row.hide === 200) assert.equal(await post("hide", { channelId: s.channel, threadTs: s.thread, hidden: false }), 200);
      observed[s.platform][role] = row;
    }
  }
  for (const s of SYSTEMS) for (const role of ROLES) assert.deepEqual(observed[s.platform][role], EXPECTED[s.platform][role], `${s.platform} ${role}`);
});

test("each chat system says where its threads are indexed, and every conversation surface answers the Activity rule", async () => {
  const { PLATFORM_IDS, capabilitiesFor } = await load("../src/platforms/registry.js");
  const { gatewayIndexesThreads } = await load("../src/web/activity-platforms.js");
  const { conversationSurface, conversationPlatforms } = await load("../src/platforms/conversation-surface.ts");
  assert.deepEqual(Object.fromEntries(PLATFORM_IDS.map((id: string) => [id, capabilitiesFor(id).threadIndex])), { slack: "native", msteams: "gateway", googlechat: "gateway" });
  assert.deepEqual(PLATFORM_IDS.filter(gatewayIndexesThreads).sort(), ["googlechat", "msteams"]);
  for (const id of conversationPlatforms()) assert.equal(typeof conversationSurface(id).activityAccess, "function", id);
  // Slack's index is kept per account: without the account and a client nothing is admitted.
  assert.deepEqual(await conversationSurface("slack").activityAccess({ ownerId: "U_MXOWN" }, "G_MATRIX", "100.000001"), { allowed: false });
});
