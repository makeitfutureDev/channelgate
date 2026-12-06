// The Activity page's reads, recorded per chat system for a seeded thread owner on Slack, Microsoft
// Teams and Google Chat: the feed (GET /api/threads), the feed's next page (POST /api/threads/more),
// the explicit history pass (POST /api/history), Done refused on a running thread, opening a thread,
// and the live stream's first push and the push its refresh key triggers after a change. The JSON
// is the contract the release Activity pages consume (ui/contracts/feed.ts): the recording was made
// before these reads went through the conversation surface (src/platforms/conversation-surface.ts:
// refreshKey, discoverHistory, threadReader, isLive) and must stay identical.
// Re-record only for an intended change: UPDATE_ACTIVITY_READS=1.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Json = Record<string, any>;
const load = (name: string): Promise<Json> => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { indexSlackThread, slackThreadIsLive } = await load("../src/gateway/slack-threads.js");
const { recordPlatformThreadRequest, platformThreadIsLive } = await load("../src/gateway/platform-threads.js");
const { recordActiveRun, clearActiveRun } = await load("../src/gateway/active-runs.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { activityRootPassForTests } = await load("../src/slack/home-threads.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");

const FIXTURE = new URL("./fixtures/activity-reads-snapshot.json", import.meta.url);
const T0 = 1_800_000_000_000;

type System = { platform: string; channel: string; owner: string; idle: string; live: string; added: string; history?: string };
const SYSTEMS: System[] = [
  { platform: "slack", channel: "G_READS", owner: "U_RDOWN", idle: "1800000001.000100", live: "1800000002.000100", added: "1800000003.000100", history: "1799999000.000100" },
  { platform: "googlechat", channel: "gchat:spaces/READS", owner: "users/RDOWN", idle: "spaces/READS/threads/T1", live: "spaces/READS/threads/T2", added: "spaces/READS/threads/T3" },
  { platform: "msteams", channel: "teams:19:reads@thread.tacv2", owner: "29:rdown", idle: "1800000001001", live: "1800000002001", added: "1800000003001" },
];

// A session's id and anything that names the moment of the request are not part of the contract.
function normalize(value: any): any {
  if (typeof value === "string") return value.replace(/\/activity\/[A-Za-z0-9_-]{8,}/g, "/activity/:id");
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "updatedAt" ? typeof item : normalize(item)]));
  return value;
}

async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>, state: { buffer: string; decoder: TextDecoder }) {
  const timer = setTimeout(() => { void reader.cancel(); }, 4000);
  try {
    while (true) {
      let end;
      while ((end = state.buffer.indexOf("\n\n")) !== -1) {
        const frame = state.buffer.slice(0, end);
        state.buffer = state.buffer.slice(end + 2);
        if (frame.includes("event: threads\n")) return JSON.parse(frame.split("data: ")[1]);
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the stream ended before a threads event");
      state.buffer += state.decoder.decode(value, { stream: true });
    }
  } finally { clearTimeout(timer); }
}

async function seed() {
  for (const table of ["platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "slack_thread_participants", "channels", "channel_meta", "thread_overrides", "active_runs", "followup_threads", "sessions"]) getDb().exec(`DELETE FROM ${table}`);
  const roots = new Map<string, Json>();
  for (const s of SYSTEMS) {
    await setUser(s.owner, { approved: true, isAdmin: false, platform: s.platform, activityIdentities: [], activityPinnedThreads: [], activityPinnedChannels: [s.channel] });
    await upsertChannelEntry(s.channel, s.platform === "slack" ? { name: "#reads", type: "private" } : { name: "reads", type: "channel", platform: s.platform });
    const entry = await getChannelEntry(s.channel);
    await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
    for (const [thread, at] of [[s.idle, T0 + 1000], [s.live, T0 + 2000]] as const) {
      if (s.platform === "slack") {
        const root = { ts: thread, user: s.owner, text: `Reads ${thread}`, latest_reply: thread };
        roots.set(`${s.channel}:${thread}`, root);
        indexSlackThread({ channelId: s.channel, slug: entry.slug, root, agentEngaged: true });
      } else {
        assert.ok(recordPlatformThreadRequest({ channelId: s.channel, slug: entry.slug, threadKey: thread, messageId: `${thread}/root`, userId: s.owner, title: `Reads ${thread}`, opened: true, threaded: true, at }));
      }
    }
    // The second thread is running a turn.
    recordActiveRun(`reads-${s.platform}`, { channelId: s.channel, slug: entry.slug, threadKey: s.live, authorId: s.owner, text: "work", startedAt: T0 + 2500 });
    // Slack's older history: an agent thread the index has not seen yet, found by the history pass.
    if (s.history) {
      roots.set(`${s.channel}:${s.history}`, { ts: s.history, user: s.owner, text: "Older reads", latest_reply: s.history });
      getDb().prepare("INSERT INTO followup_threads (thread_key, data) VALUES (?, ?)").run(`${s.channel}::${s.history}`,
        JSON.stringify({ channelId: s.channel, slug: entry.slug, threadTs: s.history, participants: [s.owner], mentioned: [], aiInvolved: true, lastTs: s.history }));
    }
  }
  return roots;
}

async function recordActivityReads(t: any, { refresh = true }: { refresh?: boolean } = {}) {
  const roots = await seed();
  const connectors: Record<string, Json> = {};
  for (const s of SYSTEMS.slice(1)) {
    connectors[s.platform] = { platform: s.platform, ready: () => true, post: async () => ({ messageId: "1" }),
      api: { listMembers: async () => [{ id: s.owner }] } };
    registerTransport(s.platform, { getConnector: () => connectors[s.platform] });
  }
  t.after(() => { for (const s of SYSTEMS.slice(1)) unregisterTransport(s.platform); });
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: {
      replies: async ({ channel, ts }: Json) => ({ messages: [roots.get(`${channel}:${ts}`)].filter(Boolean) }),
      members: async ({ channel }: Json) => ({ members: channel === SYSTEMS[0].channel ? [SYSTEMS[0].owner] : [] }),
    },
    chat: { getPermalink: async ({ channel, message_ts }: Json) => ({ permalink: `https://example.slack.com/archives/${channel}/p${String(message_ts).replace(".", "")}` }) } };
  let base = "";
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_READS", getBaseUrl: () => base, pollMs: 20,
    connectionFor: (platform: string) => (connectors[platform] ? { client: connectors[platform] } : null),
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }) }));
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  t.after(() => { for (const s of SYSTEMS) clearActiveRun(`reads-${s.platform}`); });
  const request = (url: string, init: Json = {}) => fetch(base + url, { ...init, redirect: "manual" });
  const login = async (id: string, platform: string) => {
    const grant = createActivityGrantUrl({ baseUrl: base, ownerId: id, teamId: platform === "slack" ? "T_READS" : accountBinding(platform) });
    const exchanged = await request("/activity/exchange", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(grant).hash.slice(1) }) });
    assert.equal(exchanged.status, 200, `${id} signs in`);
    const { url } = await exchanged.json(), cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
    const html = await (await request(url, { headers: { cookie } })).text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    assert.ok(csrf, `${id} has a page`);
    return { url, headers: { cookie }, post: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf } };
  };

  const observed: Json = {};
  for (const s of SYSTEMS) {
    const viewer = await login(s.owner, s.platform);
    const post = async (path: string, body: Json) => {
      const response = await request(`${viewer.url}/api/${path}`, { method: "POST", headers: viewer.post, body: JSON.stringify(body) });
      return { status: response.status, body: normalize(await response.json().catch(() => null)) };
    };
    const threads = normalize(await (await request(`${viewer.url}/api/threads`, { headers: viewer.headers })).json());
    await activityRootPassForTests(s.owner);
    const more = await post("threads/more", { group: "open" });
    const history = await post("history", {});
    await activityRootPassForTests(s.owner);
    const doneWhileRunning = await post("completion", { channelId: s.channel, threadTs: s.live, done: true });
    const opened = await request(`${viewer.url}/open/${encodeURIComponent(s.channel)}/${encodeURIComponent(s.idle)}`, { headers: viewer.headers });
    const open = { status: opened.status, location: normalize(opened.headers.get("location") || "") };
    // The live stream: its first push, then the push a new thread triggers through the refresh key
    // alone (no thread-change event is announced for it).
    const response = await request(`${viewer.url}/stream`, { headers: viewer.headers });
    const reader = response.body!.getReader(), state = { buffer: "", decoder: new TextDecoder() };
    const first = normalize(await nextEvent(reader, state));
    const entry = await getChannelEntry(s.channel);
    if (!refresh) {
      await reader.cancel();
      observed[s.platform] = { threads, more, history, doneWhileRunning, open, stream: { first } };
      continue;
    }
    if (s.platform === "slack") {
      const root = { ts: s.added, user: s.owner, text: `Reads ${s.added}`, latest_reply: s.added };
      roots.set(`${s.channel}:${s.added}`, root);
      indexSlackThread({ channelId: s.channel, slug: entry.slug, root, agentEngaged: true });
    } else {
      recordPlatformThreadRequest({ channelId: s.channel, slug: entry.slug, threadKey: s.added, messageId: `${s.added}/root`, userId: s.owner, title: `Reads ${s.added}`, opened: true, threaded: true, at: T0 + 3000 });
    }
    const refreshed = normalize(await nextEvent(reader, state));
    await reader.cancel();
    await activityRootPassForTests(s.owner);
    observed[s.platform] = { threads, more, history, doneWhileRunning, open, stream: { first, refreshed } };
  }
  return observed;
}

test("the Activity reads answer every chat system's owner with the recorded JSON", { timeout: 60_000 }, async (t) => {
  const observed = await recordActivityReads(t);
  if (process.env.UPDATE_ACTIVITY_READS === "1" || !existsSync(FIXTURE)) writeFileSync(FIXTURE, JSON.stringify(observed, null, 2) + "\n");
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8"));
  for (const s of SYSTEMS) assert.deepEqual(observed[s.platform], recorded[s.platform], s.platform);
  // The recording itself shows the behaviour it pins.
  assert.equal(recorded.slack.history.body.history.scanned, 1, "Slack's history pass found the older thread");
  assert.ok(recorded.slack.history.body.rows.some((row: Json) => row.threadTs === SYSTEMS[0].history));
  for (const s of SYSTEMS) {
    assert.equal(recorded[s.platform].doneWhileRunning.status, 409, `${s.platform}: a running thread cannot be done`);
    assert.ok(recorded[s.platform].stream.refreshed.rows.some((row: Json) => row.threadTs === s.added), `${s.platform}: the refresh pushed the new thread`);
  }
  // Each read's liveness is the chat system's own index answer.
  assert.equal(slackThreadIsLive(SYSTEMS[0].channel, SYSTEMS[0].live), true);
  for (const s of SYSTEMS.slice(1)) assert.equal(platformThreadIsLive(s.channel, s.live), true);
});

test("each conversation surface answers the Activity reads it holds", async () => {
  const { conversationSurface } = await load("../src/platforms/conversation-surface.ts");
  const homeThreads = await load("../src/slack/home-threads.js");
  const slack = conversationSurface("slack");
  // Slack's index is per account, read from Slack: its own refresh key, history pass, cached
  // evidence reader and running state.
  assert.equal(slack.refreshKey, homeThreads.homeThreadsRefreshKey);
  assert.equal(slack.discoverHistory, homeThreads.discoverSlackThreadHistory);
  assert.equal(slack.isLive, slackThreadIsLive);
  const reader = slack.threadReader();
  assert.equal(typeof reader.permalink, "function");
  assert.equal(typeof reader.inspect, "function");
  assert.notEqual(slack.threadReader(), reader, "every router gets its own cache");
  // The gateway's own index holds every thread of the other chat systems: nothing to discover or
  // cache, and its own running state.
  recordActiveRun("reads-unit", { channelId: "teams:19:unit@thread.tacv2", slug: "unit", threadKey: "1800000009001", authorId: "29:x", text: "work", startedAt: T0 });
  try {
    for (const platform of ["googlechat", "msteams"]) {
      const surface = conversationSurface(platform);
      assert.equal(surface.refreshKey, undefined, platform);
      assert.equal(surface.discoverHistory, undefined, platform);
      assert.equal(surface.threadReader, undefined, platform);
      assert.equal(surface.isLive("teams:19:unit@thread.tacv2", "1800000009001"), true, platform);
      assert.equal(surface.isLive("teams:19:unit@thread.tacv2", "1800000009002"), false, platform);
    }
  } finally { clearActiveRun("reads-unit"); }
});

test("a surface without the optional Activity reads keeps the gateway index's answers", { timeout: 60_000 }, async (t) => {
  const { conversationSurface, registerConversationSurface } = await load("../src/platforms/conversation-surface.ts");
  const originals = Object.fromEntries(SYSTEMS.map((s) => [s.platform, conversationSurface(s.platform)]));
  t.after(() => { for (const [platform, surface] of Object.entries(originals)) registerConversationSurface(platform, surface); });
  for (const s of SYSTEMS) {
    const { refreshKey: _key, discoverHistory: _history, threadReader: _reader, isLive: _live, ...rest } = originals[s.platform];
    registerConversationSurface(s.platform, rest);
  }
  const observed = await recordActivityReads(t, { refresh: false });
  const recorded = JSON.parse(readFileSync(FIXTURE, "utf8"));
  for (const s of SYSTEMS) {
    // The list itself is the same: only the reads a surface may hold change their answer.
    assert.deepEqual(observed[s.platform].threads, recorded[s.platform].threads, s.platform);
    assert.deepEqual(observed[s.platform].more, recorded[s.platform].more, s.platform);
    // Without isLive the gateway's index still knows the thread is running.
    assert.deepEqual(observed[s.platform].doneWhileRunning, recorded[s.platform].doneWhileRunning, s.platform);
    // Without discoverHistory there is no older history: nothing scanned, nothing missing.
    assert.deepEqual(observed[s.platform].history.body.history, { scanned: 0, moreHistory: false, unavailable: false }, s.platform);
  }
  // Teams and Google Chat had none of these to begin with: everything else is as recorded.
  for (const s of SYSTEMS.slice(1)) {
    assert.deepEqual(observed[s.platform].open, recorded[s.platform].open, s.platform);
    assert.deepEqual(observed[s.platform].stream.first, recorded[s.platform].stream.first, s.platform);
  }
  // Slack's stream still pushes its list, without the older thread no history pass found.
  assert.deepEqual(observed.slack.stream.first.rows.map((row: Json) => row.threadTs), [SYSTEMS[0].live, SYSTEMS[0].idle]);
  // Without a thread reader Slack has no message link to open.
  assert.equal(observed.slack.open.status, 404);
});
