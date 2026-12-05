// Whoever may use the agent may open Activity: a person a conversation names (`allowedUsers`) and
// whose roster lists them right now is a GUEST (src/gateway/activity-guests.ts). Proven here for
// Slack, Microsoft Teams and Google Chat alike, over the real router and the real surfaces with
// scripted rosters: the sign-in link (asked from a granted conversation, never elsewhere), what a
// guest's session shows (only granted conversations, only their own automations and settings),
// what it refuses (every other route, another conversation's thread by id, an admin action),
// a grant revoked and a conversation left mid-session, and a stranger refused as before.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { getUser, setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta, patchChannelMeta } = await load("../src/config/store.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { createActivityRouter, createActivityGrantUrl, createAccountActivityUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");
const { activityLaunch, replyButtonAccess, replyButtonLaunch, LAUNCH_CALL_DENIED, LAUNCH_CALL_GUEST, LAUNCH_CALL_UNSURE, LAUNCH_DASHBOARD_DENIED, LAUNCH_GUEST_UNKNOWN, LAUNCH_NOT_APPROVED } = await import("../src/gateway/dashboard-launch.ts");
const { activityStanding, forgetGuestMemberships, guestMayOpen, guestScope, guestScopedAccess, holdsGuestGrant, GUEST_SETTING_REFUSED } = await import("../src/gateway/activity-guests.ts");
const { dispatchPersonalCommand } = await import("../src/gateway/chat-home.ts");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { addSchedule, getSchedules } = await load("../src/config/schedules.js");

type System = { platform: string; guest: string; member: string; other: string; a: string; b: string; open: string; closed: string; thread: (n: number) => string };
const SYSTEMS: System[] = [
  { platform: "slack", guest: "U_GUEST", member: "U_MEMBER", other: "U_OTHER", a: "CGUESTA", b: "CGUESTB", open: "COPEN1", closed: "CCLOSED1", thread: (n) => `10${n}.000001` },
  { platform: "msteams", guest: "29:guest", member: "29:member", other: "29:other", a: "teams:19:a@thread.tacv2", b: "teams:19:b@thread.tacv2", open: "teams:19:open@thread.tacv2", closed: "teams:19:closed@thread.tacv2", thread: (n) => `170000000000${n}` },
  { platform: "googlechat", guest: "guest@example.com", member: "member@example.com", other: "other@example.com", a: "gchat:spaces/GA", b: "gchat:spaces/GB", open: "gchat:spaces/GO", closed: "gchat:spaces/GC", thread: (n) => `spaces/X/threads/T${n}` },
];
const GRANT = /\/activity\/open#/;

// Who each chat system's roster lists, per conversation; `down` makes every roster read fail.
// `reads` counts the reads of each conversation through the member-roster port, which is what the
// guest rule asks. (Teams' and Google Chat's own access rule lists members through `api`, for a
// guest exactly as for an approved person; that is not counted.)
let roster = new Map<string, string[]>(), down = false, reads = new Map<string, number>();
const members = (channelId: string, port = true) => { if (port) reads.set(channelId, (reads.get(channelId) || 0) + 1); if (down) throw Object.assign(new Error("roster unavailable"), { status: 500 }); return roster.get(channelId) || []; };
const rawOf = (channelId: string) => channelId.replace(/^(teams|gchat):/, "");
const qualified = (platform: string, raw: string) => platform === "msteams" ? `teams:${raw}` : platform === "googlechat" ? `gchat:${raw}` : raw;
function connector(platform: string) {
  return { platform, ready: () => true, post: async () => ({ messageId: "1" }),
    api: { listMembers: async (raw: string) => members(qualified(platform, raw), false).map((id) => ({ id })) },
    memberRoster: { list: async (channelId: string) => ({ members: members(channelId).map((id) => ({ id, name: id })), complete: true }) } };
}
const connectors = new Map<string, any>();
const connectAll = () => { for (const s of SYSTEMS) { connectors.set(s.platform, connector(s.platform)); registerTransport(s.platform, { getConnector: () => connectors.get(s.platform) }); } };

const slugs = new Map<string, string>();
const grant = (channelId: string, users: string[]) => patchChannelMeta(slugs.get(channelId), { allowedUsers: users });
// Each system: two conversations that may name the guest (A, B), one open to everyone and one for
// approved users, all with a thread the guest wrote in; the guest is on every roster.
async function world(s: System, { granted = [s.a] }: { granted?: string[] } = {}) {
  const extra = s.platform === "slack" ? {} : { platform: s.platform };
  await setUser(s.guest, { approved: false, isAdmin: false, name: "Gil Guest", ...extra });
  await setUser(s.member, { approved: true, isAdmin: false, name: "Mia Member", ...extra });
  await setUser(s.other, { approved: false, isAdmin: false, name: "Otto Other", ...extra });
  for (const [index, channelId] of [s.a, s.b, s.open, s.closed].entries()) {
    await upsertChannelEntry(channelId, { name: `room-${index}`, type: "channel" });
    const entry = await getChannelEntry(channelId);
    slugs.set(channelId, entry.slug);
    await saveChannelMeta(entry.slug, { access: channelId === s.open ? "everyone" : "approved", allowedUsers: granted.includes(channelId) ? [s.guest] : [] });
    roster.set(channelId, [s.guest, s.member, s.other]);
    if (s.platform !== "slack") assert.ok(recordPlatformThreadRequest({ channelId, slug: entry.slug, threadKey: s.thread(index), messageId: s.thread(index), userId: s.guest, title: `Thread ${index}`, opened: true, threaded: true }));
  }
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "schedules", "schedule_runs", "platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports(); forgetListMemberships(); forgetGuestMemberships(); resetActivityStateForTests();
  roster = new Map(); down = false; reads = new Map(); slugs.clear(); connectors.clear();
});

// One Activity router over HTTP. The default chat system's thread list is scripted: it returns a
// thread of the asking account in EVERY Slack conversation, so only the guest rule narrows it.
async function web(t: any) {
  let base = "";
  const slack = SYSTEMS[0];
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async ({ channel }: { channel: string }) => ({ members: members(channel) }) } } as any;
  const removed: any[] = [];
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => true,
    incoming: { start() {}, stop() {} } as any, readSubscriptions: async () => ({ subscriptions: [] }), pollMs: 50,
    connectionServices: { inventory: async ({ ownerId }: any) => ({ owner: ownerId, connections: [] }), remove: async (args: any) => { removed.push(args); return { ok: true }; } },
    snapshot: async (_client: unknown, userId: string) => ({ total: 4, rows: [slack.a, slack.b, slack.open, slack.closed].map((channelId, index) => (
      { channel_id: channelId, thread_ts: slack.thread(index), title: `Thread ${index}`, channelName: `#room-${index}`, status: "idle", last_message_ms: 5 - index, starter_id: userId })) }) }));
  const server: any = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const exchange = (launch: string) => fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
  async function signIn(launch: string) {
    const exchanged = await exchange(launch);
    assert.equal(exchanged.status, 200);
    const { url } = await exchanged.json() as { url: string };
    const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
    const page = await fetch(`${base}${url}`, { headers: { cookie } });
    const html = await page.text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1] || "";
    const send = (method: string) => (path: string, body: unknown = {}) => fetch(`${base}${url}${path}`, { method, redirect: "manual",
      headers: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf }, body: JSON.stringify(body) });
    return { url, html, status: page.status, cookie, csrf, get: (path: string) => fetch(`${base}${url}${path}`, { headers: { cookie }, redirect: "manual" }), post: send("POST"), del: send("DELETE") };
  }
  return { get base() { return base; }, exchange, signIn, removed,
    link: (platform: string, userId: string) => createAccountActivityUrl({ platform, userId, baseUrl: base }) as Promise<string>,
    binding: (platform: string) => platform === "slack" ? "T_WORK" : accountBinding(platform) };
}
const shown = async (session: any) => {
  const response = await session.get("/api/threads");
  return response.status === 200 ? ((await response.json()) as { rows: any[] }).rows.map((row) => row.channelId).sort() : response.status;
};

test("the guest rule itself: a named, current member of a conversation that is in use, and nobody else", async () => {
  const entry = { channelId: "C1", slug: "c1" }, meta = { access: "approved", allowedUsers: ["U1"] };
  assert.equal(holdsGuestGrant(entry, meta, "U1"), true);
  assert.equal(holdsGuestGrant(entry, { ...meta, access: "none" }, "U1"), true, "a grant is what admits in a closed channel");
  for (const [e, m, user, why] of [
    [entry, meta, "U2", "not named"], [entry, meta, "", "no account"], [null, meta, "U1", "not stored"], [entry, null, "U1", "no settings"],
    [entry, { access: "everyone" }, "U1", "a channel open to everyone names nobody"],
    [{ ...entry, isDM: true }, meta, "U1", "a direct message"], [{ ...entry, type: "im" }, meta, "U1", "a direct message"], [entry, { ...meta, isDM: true }, "U1", "a direct message"],
    [{ ...entry, archived: true }, meta, "U1", "archived"], [entry, { ...meta, disabled: true }, "U1", "disabled"], [{ ...entry, slug: "" }, meta, "U1", "no folder"],
    [entry, { ...meta, botMembership: "left" }, "U1", "the bot left"], [entry, { ...meta, excludedUsers: ["U1"] }, "U1", "excluded"],
    [entry, { ...meta, workspaceLink: { isDM: true } }, "U1", "linked to a direct message"],
  ] as Array<[any, any, string, string]>) assert.equal(holdsGuestGrant(e, m, user), false, why);

  // The roster is the other half; a roster that cannot be read is no answer and never admits.
  const deps = { loadEntry: async () => entry, loadMeta: async () => meta, isMember: async () => true };
  assert.deepEqual(await guestMayOpen("U1", "C1", deps), { ok: true, unavailable: false });
  assert.deepEqual(await guestMayOpen("U1", "C1", { ...deps, isMember: async () => false }), { ok: false, unavailable: false });
  assert.deepEqual(await guestMayOpen("U1", "C1", { ...deps, isMember: async () => { throw new Error("down"); } }), { ok: false, unavailable: true });
  assert.deepEqual(await guestMayOpen("U2", "C1", deps), { ok: false, unavailable: false });
  // A grant withdrawn while the roster was being read does not admit.
  let reads = 0;
  assert.deepEqual(await guestMayOpen("U1", "C1", { ...deps, loadMeta: async () => (reads++ ? { ...meta, allowedUsers: [] } : meta) }), { ok: false, unavailable: false });

  // Standing: an approved account and an administrator are members and are never narrowed.
  const users: Record<string, any> = { U1: { approved: false }, UA: { approved: true }, UX: { isAdmin: true } };
  const standing = (userId: string, extra = {}, options = {}) => activityStanding("slack", userId, { ...deps, loadUser: async (id: string) => users[id] || null, channels: async () => [{ ...entry, meta }], ...extra }, options);
  assert.equal((await standing("UA")).standing, "member");
  assert.equal((await standing("UX")).standing, "member");
  assert.equal((await standing("U1")).standing, "guest");
  assert.equal((await standing("UNKNOWN")).standing, "none", "no record");
  // Only the live feed's poll may reuse a decided membership answer, briefly; a request reads the roster.
  const failing = { isMember: async () => { throw new Error("down"); } };
  assert.equal((await standing("U1", failing, { remembered: true })).standing, "guest");
  assert.deepEqual(await standing("U1", failing), { standing: "none", unavailable: true });
  assert.deepEqual(await standing("U1", failing, { remembered: true }), { standing: "none", unavailable: true }, "a failed read forgets the answer");
  forgetGuestMemberships();
  assert.equal((await activityStanding("msteams", "U1", { ...deps, loadUser: async () => users.U1, channels: async () => [{ ...entry, meta }] })).standing, "none", "a grant on another chat system");
  const base = { user: { approved: true }, allows: async () => true };
  assert.equal(guestScopedAccess(base, "UA"), base);
  const narrowed = guestScopedAccess({ user: {}, allows: async () => true }, "U1", deps) as any;
  assert.deepEqual([narrowed.guest, narrowed.ownedBy, await narrowed.allows({ channelId: "C1" }), await narrowed.allows(null)], [true, "U1", true, false]);
  assert.equal(await (guestScopedAccess({ user: {}, allows: async () => false }, "U1", deps) as any).allows({ channelId: "C1" }), false, "the chat system's own rule still decides");

  // One pass reads a conversation's roster once, for the standing and for every view that asks;
  // the grant is read on every ask, so one withdrawn mid-pass is refused without another read.
  let rosterReads = 0, live: any = meta;
  const counted = { ...deps, loadMeta: async () => live, loadUser: async (id: string) => users[id] || null, channels: async () => [{ ...entry, meta: live }], isMember: async () => { rosterReads++; return true; } };
  const pass = guestScope("U1", counted);
  assert.equal((await activityStanding("slack", "U1", counted, { scope: pass })).standing, "guest");
  assert.equal(await pass.allows("C1"), true);
  assert.equal(await (guestScopedAccess({ user: {}, allows: async () => true }, "U1", counted, pass) as any).allows({ channelId: "C1" }), true);
  assert.equal((await activityStanding("slack", "U1", counted, { scope: pass })).standing, "guest");
  assert.equal(rosterReads, 1);
  live = { ...meta, allowedUsers: [] };
  assert.deepEqual([await pass.allows("C1"), await activityStanding("slack", "U1", counted, { scope: pass }), rosterReads], [false, { standing: "none", unavailable: false }, 1]);
  // Another account's pass is never used for this one.
  live = meta;
  const foreign = guestScope("U2", { ...counted, isMember: async () => { throw new Error("not asked"); } });
  assert.equal((await activityStanding("slack", "U1", counted, { scope: foreign })).standing, "guest");
  assert.equal(await (guestScopedAccess({ user: {}, allows: async () => true }, "U1", counted, foreign) as any).allows({ channelId: "C1" }), true);
  // A pass whose roster read failed says so, and the standing is "could not be checked".
  const failed = guestScope("U1", { ...counted, ...failing });
  assert.deepEqual(await activityStanding("slack", "U1", { ...counted, ...failing }, { scope: failed }), { standing: "none", unavailable: true });
});

for (const s of SYSTEMS) {
  test(`${s.platform}: a guest gets a private link from a granted conversation only; a call, another conversation and a stranger are refused in words`, async (t) => {
    await world(s);
    connectAll();
    const w = await web(t);
    // The real mint; the launch accepts only an https link, which the loopback test server is not.
    const grantUrl = async (args: any) => String(await createAccountActivityUrl({ ...args, baseUrl: w.base })).replace(/^http:/, "https:");
    const ask = (request: any) => activityLaunch({ platform: s.platform, connector: connectors.get(s.platform), ...request }, { voiceAvailable: () => true, grantUrl });

    const link = await ask({ kind: "dashboard", userId: s.guest, conversationId: s.a, threadKey: s.thread(0) });
    assert.equal(link.ok, true, JSON.stringify(link));
    assert.match((link as any).url, GRANT);
    for (const [request, text] of [
      [{ kind: "call", userId: s.guest, conversationId: s.a }, LAUNCH_CALL_GUEST],
      [{ kind: "dashboard", userId: s.guest, conversationId: s.b }, LAUNCH_NOT_APPROVED], // not named there
      [{ kind: "dashboard", userId: s.guest, conversationId: s.open }, LAUNCH_NOT_APPROVED], // open to everyone names nobody
      [{ kind: "dashboard", userId: s.guest }, LAUNCH_NOT_APPROVED], // no conversation
      [{ kind: "dashboard", userId: s.other, conversationId: s.a }, LAUNCH_NOT_APPROVED], // a member of it without a grant
      [{ kind: "dashboard", userId: "nobody", conversationId: s.a }, LAUNCH_NOT_APPROVED], // no record at all
    ] as Array<[any, string]>) {
      const refused = await ask(request);
      assert.deepEqual([refused.ok, refused.text], [false, text], JSON.stringify(request));
      assert.doesNotMatch(JSON.stringify(refused), GRANT);
    }
    // A grant on another chat system's conversation is not this account's.
    const elsewhere = SYSTEMS.find((x) => x.platform !== s.platform)!;
    assert.equal((await ask({ kind: "dashboard", userId: s.guest, conversationId: elsewhere.a })).ok, false);
    // A roster that cannot be read is said so, and mints nothing.
    down = true;
    assert.deepEqual(await ask({ kind: "dashboard", userId: s.guest, conversationId: s.a }), { ok: false, kind: "dashboard", text: LAUNCH_CALL_UNSURE });
    assert.equal(await w.link(s.platform, s.guest), "");
    down = false;
    // Off the roster: the grant alone is not enough.
    roster.set(s.a, [s.member]);
    assert.equal((await ask({ kind: "dashboard", userId: s.guest, conversationId: s.a })).ok, false);
    assert.equal(await w.link(s.platform, s.guest), "");
    roster.set(s.a, [s.guest, s.member]);

    // The reply buttons: Dashboard for a guest of that conversation, never Call, never elsewhere.
    const click = (kind: string, userId: string, conversationId: string) => ({ kind, platform: s.platform, userId, conversationId, threadKey: "", connector: connectors.get(s.platform) }) as any;
    assert.deepEqual(await replyButtonAccess(click("dashboard", s.guest, s.a)), { ok: true });
    assert.deepEqual(await replyButtonAccess(click("call", s.guest, s.a)), { ok: false, text: LAUNCH_CALL_DENIED });
    assert.deepEqual(await replyButtonAccess(click("dashboard", s.guest, s.b)), { ok: false, text: LAUNCH_DASHBOARD_DENIED });
    assert.deepEqual(await replyButtonAccess(click("dashboard", s.other, s.a)), { ok: false, text: LAUNCH_DASHBOARD_DENIED });
    assert.match(((await replyButtonLaunch(click("dashboard", s.guest, s.a), { grantUrl })) as any).url, GRANT);

    // A named guest the gateway has never heard from has no record: the click is answered with
    // what to do, on every path, and a link minted anyway signs nobody in. Once their first
    // message has made the record (as the message intake does), the same click works.
    const unseen = s.platform === "googlechat" ? "unseen@example.com" : s.platform === "msteams" ? "29:unseen" : "U_UNSEEN";
    await grant(s.a, [s.guest, unseen]);
    roster.set(s.a, [s.guest, s.member, unseen]);
    assert.equal(await getUser(unseen), null);
    assert.deepEqual(await replyButtonAccess(click("dashboard", unseen, s.a)), { ok: false, text: LAUNCH_GUEST_UNKNOWN });
    assert.deepEqual(await replyButtonLaunch(click("dashboard", unseen, s.a), { grantUrl }), { ok: false, kind: "dashboard", text: LAUNCH_GUEST_UNKNOWN });
    assert.deepEqual(await ask({ kind: "dashboard", userId: unseen, conversationId: s.a }), { ok: false, kind: "dashboard", text: LAUNCH_GUEST_UNKNOWN });
    assert.deepEqual(await replyButtonAccess(click("dashboard", unseen, s.b)), { ok: false, text: LAUNCH_DASHBOARD_DENIED }, "not named there: nothing about a record");
    assert.equal(await w.link(s.platform, unseen), "");
    assert.equal((await w.exchange(createActivityGrantUrl({ baseUrl: w.base, ownerId: unseen, teamId: w.binding(s.platform) }))).status, 403);
    assert.equal(await getUser(unseen), null, "a click creates no account");
    await setUser(unseen, { name: "Una Unseen", ...(s.platform === "slack" ? {} : { platform: s.platform }) });
    assert.deepEqual(await replyButtonAccess(click("dashboard", unseen, s.a)), { ok: true });
    const first = await replyButtonLaunch(click("dashboard", unseen, s.a), { grantUrl }) as any;
    assert.match(first.url, GRANT);
    assert.equal((await w.exchange(first.url.replace(/^https:/, "http:"))).status, 200);
    await grant(s.a, [s.guest]);

    // Typed `/dashboard`: the link goes only where the guest alone reads it; with no private
    // path, or a private post that failed, the conversation hears words and no link.
    for (const where of ["in-place", "none", "failed"]) {
      const shared: string[] = [], priv: string[] = [];
      const privately = where === "none" ? { where: "none", send: async () => null }
        : { where: where === "failed" ? "direct-message" : where, send: async (markdown: string) => { if (where === "failed") return null; priv.push(markdown); return { where, conversationId: "x", messageId: "1", text: markdown }; } };
      assert.equal(await dispatchPersonalCommand({ platform: s.platform, actor: s.guest, text: "/dashboard", privately: privately as any, connector: connectors.get(s.platform), conversationId: s.a, threadKey: "" }, async (said: string) => { shared.push(said); }, { launch: ask } as any), true);
      assert.ok(shared.every((said) => !GRANT.test(said)), `${where}: ${shared}`);
      assert.equal(priv.filter((said) => GRANT.test(said)).length, where === "in-place" ? 1 : 0, where);
      if (where !== "in-place") assert.equal(shared.length, 1, "told in words");
    }

    // A stranger: no link, and a grant minted for them anyway signs nobody in.
    for (const userId of [s.other, "nobody"]) {
      assert.equal(await w.link(s.platform, userId), "", userId);
      const forged = createActivityGrantUrl({ baseUrl: w.base, ownerId: userId, teamId: w.binding(s.platform) });
      assert.equal((await w.exchange(forged)).status, 403, userId);
    }
    // The guest's link is bound to their account on their own chat system.
    assert.equal(await w.link(elsewhere.platform, s.guest), "");
  });

  test(`${s.platform}: a guest's session shows only the conversations that name them, follows a second grant, a revoked grant and a left conversation, and ends with nothing left`, async (t) => {
    await world(s);
    connectAll();
    const w = await web(t);
    const session = await w.signIn(await w.link(s.platform, s.guest));
    assert.equal(session.status, 200);
    // The page offers what a guest has: no calls, ROI or subscriptions.
    assert.match(session.html, /"guest":true/);
    assert.match(session.html, /"voiceCalls":false/);
    assert.doesNotMatch(session.html, /<a href="[^"]*\/(calls|roi|subscriptions)"/);
    assert.deepEqual(await shown(session), [s.a]);

    // A second grant shows that conversation too, and nothing else: not the one open to everyone.
    await grant(s.b, [s.guest]);
    assert.deepEqual(await shown(session), [s.a, s.b].sort());
    // An approved person's own session is what it always was.
    const member = await w.signIn(await w.link(s.platform, s.member));
    // (Only Slack's scripted list has threads of the member; elsewhere the threads are the guest's.)
    assert.deepEqual(await shown(member), s.platform === "slack" ? [s.a, s.b, s.closed, s.open].sort() : []);
    assert.doesNotMatch(member.html, /"guest":true/);
    assert.match(member.html, /<a href="[^"]*\/calls"/);

    // Revoked in one conversation: gone from the very next request.
    await grant(s.a, [s.member]);
    assert.deepEqual(await shown(session), [s.b]);
    // Left the other one: gone from the very next request, and with nothing left the session ends.
    roster.set(s.b, [s.member]);
    assert.equal(await shown(session), 403);
    assert.equal((await session.get("/api/settings")).status, 403);
    assert.equal((await session.get("")).status, 403);
    // Back on the roster the same session works again; the grant withdrawn ends it for good.
    roster.set(s.b, [s.guest, s.member]);
    assert.deepEqual(await shown(session), [s.b]);
    await grant(s.b, []);
    assert.equal(await shown(session), 403);
    assert.equal(await w.link(s.platform, s.guest), "");
    // Approved later, the person is a member like any other.
    await setUser(s.guest, { approved: true });
    assert.deepEqual(await shown(session), [s.a, s.b, s.closed, s.open].sort());
  });

  test(`${s.platform}: a guest with two grants who leaves one keeps the other; a roster that cannot be read shows nothing`, async (t) => {
    await world(s, { granted: [s.a, s.b] });
    connectAll();
    const w = await web(t);
    const session = await w.signIn(await w.link(s.platform, s.guest));
    assert.deepEqual(await shown(session), [s.a, s.b].sort());
    roster.set(s.a, [s.member]);
    assert.deepEqual(await shown(session), [s.b]);
    // Nothing is shown, and it is "try again", not an ended session: the same session works
    // again once the roster answers, as an approved person's does through the same outage.
    down = true;
    assert.equal(await shown(session), 503, "fails closed, for now");
    assert.equal((await session.get("/api/settings")).status, 503);
    assert.equal((await session.post("/api/channel-pin", { channelId: s.b, pinned: true })).status, 503);
    assert.deepEqual((await getUser(s.guest)).activityPinnedChannels ?? [], []);
    down = false;
    assert.deepEqual(await shown(session), [s.b]);
    // One request reads each conversation's roster once, however many checks it makes.
    await grant(s.a, [s.guest]); // named again in A, which they left: asked, refused, asked once
    for (const request of [() => session.get("/api/threads"), () => session.get("/api/automations"), () => session.post("/api/channel-pin", { channelId: s.b, pinned: true })]) {
      reads = new Map();
      assert.equal((await request()).status, 200);
      for (const channelId of [s.a, s.b]) assert.ok((reads.get(channelId) || 0) <= 1, `${channelId} read ${reads.get(channelId)} times`);
      assert.equal(reads.get(s.b), 1);
      for (const channelId of [s.open, s.closed]) assert.equal(reads.get(channelId) || 0, 0, `${channelId} names nobody`);
    }
  });

  test(`${s.platform}: every route outside a guest's Activity is refused, and so is another conversation, another person's automation and an admin action`, async (t) => {
    await world(s);
    connectAll();
    const w = await web(t);
    const at = encodeURIComponent, mine = addSchedule({ channelId: s.a, slug: slugs.get(s.a), cron: "0 9 * * *", prompt: "mine", description: "Guest's own", createdBy: s.guest });
    const theirs = addSchedule({ channelId: s.a, slug: slugs.get(s.a), cron: "0 9 * * *", prompt: "theirs", description: "A member's", createdBy: s.member });
    const elsewhere = addSchedule({ channelId: s.open, slug: slugs.get(s.open), cron: "0 9 * * *", prompt: "elsewhere", description: "Guest's, elsewhere", createdBy: s.guest });
    const session = await w.signIn(await w.link(s.platform, s.guest));

    // Views a guest does not have: answered "not found", so the guest's own page does not end.
    for (const path of ["/api/skills", `/api/skills/${at(s.a)}`, "/api/api-tokens", `/api/api-tokens/${at(s.a)}`, "/api/subscriptions", "/api/calls", "/api/calls/abc",
      "/api/automations/roi", "/api/devices", "/api/incoming-calls", "/api/passkeys", "/call/abc/events", "/calls/abc/thread/0"]) assert.equal((await session.get(path)).status, 404, path);
    for (const [path, body] of [["/call/start", { channelId: s.a }], ["/api/completion-all", { confirmed: true }], ["/api/completion-channel", { channelId: s.a, confirmed: true }],
      ["/api/history", {}], ["/api/devices", {}], ["/api/automations/roi/default", { hourlyRate: 1 }], ["/api/automations/roi/skill", {}],
      ["/api/subscriptions/claude/default", {}]] as Array<[string, unknown]>) {
      assert.equal((await session.post(path, body)).status, 404, path);
    }
    for (const path of [`/api/skills/${at(s.a)}`, `/api/api-tokens/${at(s.a)}`, "/api/passkeys/register/options"]) assert.notEqual((await session.post(path, { selected: [], name: "t" })).status, 200, path);
    for (const page of ["/skills", "/roi", "/subscriptions", "/calls", "/call?channel=" + at(s.a), "/passkeys"]) {
      const response = await session.get(page);
      assert.ok(response.status === 303 || response.status === 404, `${page} ${response.status}`);
      if (["/skills", "/roi", "/subscriptions", "/calls"].includes(page)) assert.deepEqual([response.status, response.headers.get("location")], [303, session.url], page);
    }
    for (const page of ["/settings", "/settings/connections", "/automations"]) assert.equal((await session.get(page)).status, 200, page);

    // Another conversation's thread by id (one the guest even wrote in), and its pin.
    for (const channelId of [s.open, s.closed, s.b]) {
      const index = [s.a, s.b, s.open, s.closed].indexOf(channelId), threadTs = s.thread(index);
      assert.equal((await session.get(`/open/${at(channelId)}/${at(threadTs)}`)).status, 403, channelId);
      for (const [path, body] of [["/api/hide", { hidden: true }], ["/api/pin", { pinned: true }], ["/api/comment", { comment: "x" }], ["/api/completion", { done: true }], ["/api/later", { later: true }]] as Array<[string, any]>) {
        assert.equal((await session.post(path, { channelId, threadTs, ...body })).status, 403, `${path} ${channelId}`);
      }
      assert.equal((await session.post("/api/channel-pin", { channelId, pinned: true })).status, 403, channelId);
      assert.equal((await session.get(`/api/automations/${at(channelId)}`)).status, 403, channelId);
      assert.equal((await session.post(`/api/automations/${at(channelId)}/${elsewhere.id}/delete`)).status, 403, channelId);
    }
    assert.deepEqual((await getUser(s.guest)).activityPinnedChannels ?? [], []);
    assert.equal((await session.post("/api/channel-pin", { channelId: s.a, pinned: true })).status, 200);
    if (s.platform !== "slack") assert.equal((await session.post("/api/hide", { channelId: s.a, threadTs: s.thread(0), hidden: true })).status, 200);

    // Automations: only what the guest created, only in a conversation that names them.
    const channels = (await (await session.get("/api/automations")).json()) as { channels: any[] };
    assert.deepEqual(channels.channels.map((c) => [c.channelId, c.count]), [[s.a, 1]]);
    const listed = (await (await session.get(`/api/automations/${at(s.a)}`)).json()) as { automations: any[] };
    assert.deepEqual(listed.automations.map((item) => [item.id, item.mine]), [[mine.id, true]]);
    const board = (await (await session.get("/api/automations/board")).json()) as { automations: any[]; viewer: any };
    assert.deepEqual([board.automations.map((item) => item.id), board.viewer.isAdmin], [[mine.id], false]);
    assert.equal((await session.get(`/api/automations/${at(s.a)}/${mine.id}/runs`)).status, 200);
    for (const id of [theirs.id, "deleted1"]) assert.equal((await session.get(`/api/automations/${at(s.a)}/${id}/runs`)).status, 403, id);
    for (const action of ["update", "run", "acknowledge", "roi", "delete"]) assert.notEqual((await session.post(`/api/automations/${at(s.a)}/${theirs.id}/${action}`, { enabled: false })).status, 200, action);
    assert.equal(getSchedules().find((item: any) => item.id === theirs.id).enabled, true);
    assert.equal((await session.post(`/api/automations/${at(s.a)}/${mine.id}/update`, { enabled: false })).status, 200);
    assert.equal(getSchedules().find((item: any) => item.id === mine.id).enabled, false);
    assert.equal((await session.post(`/api/automations/${at(s.a)}/${mine.id}/delete`)).status, 200);
    assert.deepEqual(getSchedules().map((item: any) => item.id).sort(), [theirs.id, elsewhere.id].sort());

    // Settings: the guest's own record only, whatever the request names; a closed set of actions.
    const settings = (await (await session.get("/api/settings")).json()) as any;
    assert.deepEqual([settings.account.id, settings.account.role, settings.skills.options, settings.ssh.keys], [s.guest, "guest", [], []]);
    const before = JSON.stringify(await getUser(s.member));
    const saved = await session.post("/api/settings", { action: "replyMentions", enabled: true, userId: s.member, ownerId: s.member, isAdmin: true, approved: true });
    assert.equal(saved.status, 200);
    assert.equal(JSON.stringify(await getUser(s.member)), before, "another person's settings are untouched");
    const now = await getUser(s.guest);
    assert.deepEqual([now.replyMentions, now.isAdmin, now.approved], [true, false, false]);
    for (const action of ["ssh.add", "ssh.remove", "skills.save", "voice.save", "nope", ""]) {
      const refused = await session.post("/api/settings", { action, publicKey: "ssh-ed25519 AAAA", selected: [] });
      assert.deepEqual([refused.status, ((await refused.json()) as any).error], [404, GUEST_SETTING_REFUSED], action);
    }
    // Connections are asked for the session's account, never one the request names.
    assert.equal(((await (await session.get(`/api/connections?ownerId=${at(s.member)}`)).json()) as any).owner, s.guest);
    assert.equal((await session.del("/api/connections/ca_other")).status, 200);
    assert.deepEqual(w.removed.map((args: any) => [args.ownerId, args.connectionId]), [[s.guest, "ca_other"]]);
    // The session is still the guest's after every refusal above.
    assert.deepEqual(await shown(session), [s.a]);
  });
}

test("a guest signs in by chat link only: no administrator hand-off and no passkey session", async (t) => {
  const s = SYSTEMS[0];
  await world(s);
  connectAll();
  const w = await web(t);
  const session = await w.signIn(await w.link(s.platform, s.guest));
  assert.notEqual((await session.get("/passkeys")).status, 200);
  assert.notEqual((await session.post("/api/passkeys/register/options")).status, 200);
  // The live feed ends when the guest's last conversation is gone.
  const stream = await fetch(`${w.base}${session.url}/stream`, { headers: { cookie: session.cookie } });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader(), decoder = new TextDecoder();
  let seen = "";
  const until = async (pattern: RegExp) => { while (!pattern.test(seen)) { const { value, done } = await reader.read(); if (done) break; seen += decoder.decode(value); } return pattern.test(seen); };
  assert.ok(await until(/event: threads\ndata: .*CGUESTA/));
  assert.doesNotMatch(seen, /COPEN1|CCLOSED1|CGUESTB/);
  // A roster that cannot be read does not end the feed; a withdrawn grant does.
  forgetGuestMemberships(); down = true;
  assert.ok(await until(/event: threads-unavailable/));
  assert.doesNotMatch(seen, /access-ended/);
  down = false;
  await grant(s.a, []);
  assert.ok(await until(/event: access-ended/));
  await reader.cancel().catch(() => {});
});
