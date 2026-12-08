// What the Activity page's write actions do, for every chat system and every kind of viewer: Hide,
// Later, Done (and their undo), a channel card's Close all (its preview count and the write) and
// Mark all done. For each action the table records the HTTP status, the answer's JSON, the stored
// state afterwards (the viewer's hidden mark, the thread's later and done marks, the viewer's
// follow-up done marker) and, on Slack, the reactions the done marker added or removed. Viewers: the
// thread's starter, the starter's account on another chat system linked by an administrator,
// another member who took part in the thread, and an approved account that is no member. The whole
// table is recorded once and must stay identical: it guards the writes moving behind each chat
// system's conversation surface (src/web/activity.js, the surface's setThreadState, markAllDone,
// openOwnedCount and afterDone).
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readFileSync } from "node:fs";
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
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");

const ROLES = ["owner", "linked", "participant", "outsider"] as const;
type Role = typeof ROLES[number];
type System = { platform: string; channel: string; thread: string; accounts: Record<Role, { id: string; platform: string }> };

const SYSTEMS: System[] = [
  { platform: "slack", channel: "G_WRITES", thread: "200.000001",
    accounts: { owner: { id: "U_WROWN", platform: "slack" }, linked: { id: "29:wrslacklink", platform: "msteams" },
      participant: { id: "U_WRPART", platform: "slack" }, outsider: { id: "U_WRNON", platform: "slack" } } },
  { platform: "googlechat", channel: "gchat:spaces/WRITES", thread: "spaces/WRITES/threads/T1",
    accounts: { owner: { id: "users/WROWN", platform: "googlechat" }, linked: { id: "U_WRGLINK", platform: "slack" },
      participant: { id: "users/WRPART", platform: "googlechat" }, outsider: { id: "users/WRNON", platform: "googlechat" } } },
  { platform: "msteams", channel: "teams:19:writes@thread.tacv2", thread: "1700000000101",
    accounts: { owner: { id: "29:wrown", platform: "msteams" }, linked: { id: "U_WRTLINK", platform: "slack" },
      participant: { id: "29:wrpart", platform: "msteams" }, outsider: { id: "29:wrnon", platform: "msteams" } } },
];
const slackOf = SYSTEMS[0];

// Recorded against the write code before it moved behind the conversation surfaces; never re-recorded.
const WAITING = "large_orange_circle";
const EXPECTED: Record<string, Record<Role, Json>> = JSON.parse(readFileSync(new URL("./fixtures/activity-write-matrix.json", import.meta.url), "utf8"));

test("Activity write matrix: chat system x action x viewer is unchanged", { timeout: 90_000 }, async (t) => {
  for (const table of ["platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "slack_running_reactions", "slack_thread_participants", "channels", "channel_meta", "thread_overrides", "followup_done"]) getDb().exec(`DELETE FROM ${table}`);
  const rosters = new Map<string, string[]>();
  const connectors: Record<string, Json> = {};
  for (const s of SYSTEMS.slice(1)) {
    rosters.set(s.platform, [s.accounts.owner.id, s.accounts.participant.id]);
    connectors[s.platform] = { platform: s.platform, ready: () => true, post: async () => ({ messageId: "1" }),
      api: { listMembers: async () => (rosters.get(s.platform) || []).map((id) => ({ id })) } };
    registerTransport(s.platform, { getConnector: () => connectors[s.platform] });
  }
  t.after(() => { for (const s of SYSTEMS.slice(1)) unregisterTransport(s.platform); });

  for (const s of SYSTEMS) for (const role of ROLES) {
    const { id, platform } = s.accounts[role];
    await setUser(id, { approved: true, isAdmin: false, platform, activityIdentities: [], activityPinnedThreads: [], activityPinnedChannels: [] });
  }

  const slackRoots = new Map<string, Json>();
  const slackMembers: Record<string, string[]> = { [slackOf.channel]: [slackOf.accounts.owner.id, slackOf.accounts.participant.id] };
  for (const s of SYSTEMS) {
    await upsertChannelEntry(s.channel, s.platform === "slack" ? { name: "#writes", type: "private" } : { name: "writes", type: "channel", platform: s.platform });
    const entry = await getChannelEntry(s.channel);
    await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
    if (s.platform === "slack") {
      const root = { ts: s.thread, user: s.accounts.owner.id, text: "Write matrix" };
      slackRoots.set(`${s.channel}:${s.thread}`, root);
      indexSlackThread({ channelId: s.channel, slug: entry.slug, root, agentEngaged: true });
      recordSlackThreadParticipation(s.channel, s.thread, s.accounts.participant.id, "200.000009");
    } else {
      assert.ok(recordPlatformThreadRequest({ channelId: s.channel, slug: entry.slug, threadKey: s.thread, messageId: `${s.thread}/root`, userId: s.accounts.owner.id, title: "Write matrix", opened: true, threaded: true }));
      assert.ok(recordPlatformThreadRequest({ channelId: s.channel, slug: entry.slug, threadKey: s.thread, messageId: `${s.thread}/part`, userId: s.accounts.participant.id, title: "Write matrix" }));
    }
  }

  // The Slack done marker: every reaction the gateway adds or removes on a thread root.
  const reactions: string[] = [];
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: {
      replies: async ({ channel, ts }: Json) => ({ messages: [slackRoots.get(`${channel}:${ts}`)].filter(Boolean) }),
      members: async ({ channel }: Json) => ({ members: slackMembers[channel] || [] }),
    },
    reactions: {
      // The table records the Done and Later markers. The root's "waiting for a person" marker
      // came later and follows them (test/thread-running-reaction.test.ts holds its rule).
      add: async ({ name }: Json) => { if (name !== WAITING) reactions.push(`+${name}`); return { ok: true }; },
      remove: async ({ name }: Json) => { if (name !== WAITING) reactions.push(`-${name}`); return { ok: true }; },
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
    return { url, post: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf } };
  };
  // The linked viewers: the starter's account on another chat system, linked by an administrator.
  await setActivityIdentities(slackOf.accounts.owner.id, [slackOf.accounts.linked.id]);
  await setActivityIdentities(SYSTEMS[1].accounts.linked.id, [SYSTEMS[1].accounts.owner.id]);
  await setActivityIdentities(SYSTEMS[2].accounts.linked.id, [SYSTEMS[2].accounts.owner.id]);

  // The stored state one write leaves: the viewer's hidden mark, the thread's later and done marks,
  // the follow-up done marker of every account of the system, and the Slack reactions since the write.
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 20)); };
  const stateOf = (s: System) => {
    const ids = ROLES.map((role) => s.accounts[role].id);
    const thread = s.platform === "slack"
      ? getDb().prepare("SELECT done_ms, later_ms FROM slack_threads WHERE channel_id=? AND thread_ts=?").get(s.channel, s.thread)
      : getDb().prepare("SELECT done_ms, later_ms, status FROM platform_threads WHERE channel_id=? AND thread_ts=?").get(s.channel, s.thread);
    const hidden = s.platform === "slack"
      ? getDb().prepare("SELECT user_id FROM slack_thread_participants WHERE channel_id=? AND thread_ts=? AND hidden_ms>0 ORDER BY user_id").all(s.channel, s.thread)
      : getDb().prepare("SELECT user_id FROM platform_thread_participants WHERE channel_id=? AND thread_ts=? AND hidden_ms>0 ORDER BY user_id").all(s.channel, s.thread);
    const followups = getDb().prepare("SELECT user_id FROM followup_done WHERE thread_key=? ORDER BY user_id").all(`${s.channel}::${s.thread}`);
    return {
      done: Number(thread?.done_ms) > 0, later: Number(thread?.later_ms) > 0, ...(thread?.status ? { status: thread.status } : {}),
      hidden: hidden.map((row: Json) => ROLES.find((role) => s.accounts[role].id === row.user_id) || "?"),
      followupDone: followups.map((row: Json) => ROLES.find((role) => s.accounts[role].id === row.user_id) || "?"),
      reactions: reactions.splice(0),
    };
  };

  const observed: Record<string, Record<string, Json>> = {};
  for (const s of SYSTEMS) {
    observed[s.platform] = {};
    for (const role of ROLES) {
      const viewer = await login(s.accounts[role].id, s.accounts[role].platform);
      const steps: Json = {};
      const write = async (name: string, path: string, body: Json) => {
        const response = await request(`${viewer.url}/api/${path}`, { method: "POST", headers: viewer.post, body: JSON.stringify(body) });
        const text = await response.text();
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { json = null; }
        await settle();
        steps[name] = { status: response.status, json, state: stateOf(s) };
      };
      const thread = { channelId: s.channel, threadTs: s.thread };
      await write("hide", "hide", { ...thread, hidden: true });
      await write("unhide", "hide", { ...thread, hidden: false });
      await write("later", "later", { ...thread, later: true });
      await write("unlater", "later", { ...thread, later: false });
      await write("done", "completion", { ...thread, done: true });
      await write("reopen", "completion", { ...thread, done: false });
      await write("closeAllPreview", "completion-channel", { channelId: s.channel, preview: true });
      await write("closeAll", "completion-channel", { channelId: s.channel, confirmed: true });
      await write("reopenAfterCloseAll", "completion", { ...thread, done: false });
      await write("markAllDone", "completion-all", { confirmed: true });
      await write("reopenAfterMarkAll", "completion", { ...thread, done: false });
      // Each viewer starts from the same state: nothing hidden, open, no follow-up marker.
      getDb().prepare(s.platform === "slack" ? "UPDATE slack_thread_participants SET hidden_ms=0, dismissed_ms=0 WHERE channel_id=?" : "UPDATE platform_thread_participants SET hidden_ms=0 WHERE channel_id=?").run(s.channel);
      getDb().prepare("DELETE FROM followup_done WHERE thread_key=?").run(`${s.channel}::${s.thread}`);
      observed[s.platform][role] = steps;
    }
  }
  for (const s of SYSTEMS) for (const role of ROLES) assert.deepEqual(observed[s.platform][role], EXPECTED[s.platform]?.[role], `${s.platform} ${role}`);
});
