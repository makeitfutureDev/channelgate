// The sign-in exchange of a private Activity link, in a real page: the link a `/call` answer
// carries on Slack, Google Chat or Microsoft Teams opens the dashboard with the call overlay bound
// to that conversation, and the page leaves only for this origin's own session page with plain
// `call`/`thread` values. Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Json = Record<string, any>;
const load = (name: string): Promise<Json> => import(name);

const SLACK = "U_LAUNCH", TEAMS = "29:launch", GCHAT = "launch@example.com", GCHAT_NAME = "users/5678";
const SLACK_CHANNEL = "CLAUNCH1", SLACK_THREAD = "100.000001";
const TEAMS_CHANNEL = "teams:19:launch@thread.tacv2", TEAMS_THREAD = "1700000000000";
const SPACE = "gchat:spaces/AAA", SPACE_THREAD = "spaces/AAA/threads/T1";
const FAILED = "This private link expired or is unavailable. Sign in with your saved passkey, or open a new Dashboard link from your chat with the agent.";

test("a call link from Slack, Google Chat or Teams lands on the dashboard bound to its conversation; any other destination is refused", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
  const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
  const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
  const { createActivityRouter, createActivityGrantUrl, createAccountActivityUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
  const { activityCallPath } = await import("../src/web/activity-launch.ts");

  await setUser(SLACK, { approved: true, isAdmin: false, name: "Launch person" });
  await setUser(TEAMS, { approved: true, isAdmin: false, name: "Launch person", platform: "msteams" });
  await setUser(GCHAT, { approved: true, isAdmin: false, name: "Launch person", platform: "googlechat", googleChatUserName: GCHAT_NAME });
  for (const [id, name] of [[SLACK_CHANNEL, "general"], [TEAMS_CHANNEL, "finance"], [SPACE, "launch"]]) await upsertChannelEntry(id, { name, type: "channel" });
  const teams = await getChannelEntry(TEAMS_CHANNEL), space = await getChannelEntry(SPACE);
  for (const id of [SLACK_CHANNEL, TEAMS_CHANNEL, SPACE]) await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: teams.slug, threadKey: TEAMS_THREAD, messageId: TEAMS_THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  assert.ok(recordPlatformThreadRequest({ channelId: SPACE, slug: space.slug, threadKey: SPACE_THREAD, messageId: "spaces/AAA/messages/M1", userId: GCHAT, title: "Launch plan", opened: true, threaded: true }));
  const teamsConnector = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: TEAMS }] } };
  const chatConnector = { platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: GCHAT_NAME }] } };
  registerTransport("msteams", { getConnector: () => teamsConnector });
  registerTransport("googlechat", { getConnector: () => chatConnector });

  let base = "";
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [SLACK] }) } };
  const app = express();
  // The checkout's own dashboard release, for the views it provides (as the web app mounts it): the
  // dashboard is its Activity page once the release provides it, the server-rendered page before.
  const { serveUiRelease, uiAssets } = await import("../src/web/ui-assets.ts");
  const ui = uiAssets();
  app.use("/ui", serveUiRelease(ui));
  app.use("/activity", createActivityRouter({ ui, getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => true,
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }),
    snapshot: async () => ({ rows: [], total: 0 }) }));
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); resetTransports(); server.closeAllConnections(); server.close(resolve); }));

  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const browser = await chromium.launch({ headless: true, ...(process.env.CG_BROWSER_EXECUTABLE ? { executablePath: process.env.CG_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());

  // The link each chat system's `/call` answer carries, opened in a fresh browser: the page
  // exchanges the secret and lands on the session page with the overlay bound to the target.
  const launches = [
    { system: "Slack", next: activityCallPath(SLACK_CHANNEL, SLACK_THREAD), link: () => createActivityGrantUrl({ baseUrl: base, ownerId: SLACK, teamId: "T_WORK", next: activityCallPath(SLACK_CHANNEL, SLACK_THREAD) }), target: { channelId: SLACK_CHANNEL, threadTs: SLACK_THREAD } },
    { system: "Google Chat", next: activityCallPath(SPACE, SPACE_THREAD), link: () => createAccountActivityUrl({ platform: "googlechat", userId: GCHAT, baseUrl: base, next: activityCallPath(SPACE, SPACE_THREAD) }), target: { channelId: SPACE, threadTs: SPACE_THREAD } },
    { system: "Microsoft Teams", next: activityCallPath(TEAMS_CHANNEL, TEAMS_THREAD), link: () => createAccountActivityUrl({ platform: "msteams", userId: TEAMS, baseUrl: base, next: activityCallPath(TEAMS_CHANNEL, TEAMS_THREAD) }), target: { channelId: TEAMS_CHANNEL, threadTs: TEAMS_THREAD } },
  ];
  for (const { system, next, link, target } of launches) {
    assert.ok(next, `${system}: a valid call destination`);
    const url = await link();
    assert.match(url, /\/activity\/open#[A-Za-z0-9_-]{43}$/, `${system}: a sign-in link`);
    const context = await browser.newContext(), page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.goto(url);
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}\?call=/);
    const landed = new URL(page.url());
    assert.equal(landed.origin, base, system);
    assert.equal(landed.search, next, `${system}: the destination survives the exchange unchanged`);
    assert.deepEqual([landed.searchParams.get("call"), landed.searchParams.get("thread")], [target.channelId, target.threadTs], system);
    assert.ok((await page.content()).includes(`"callTarget":${JSON.stringify(target)}`), `${system}: the dashboard is bound to the call target`);
    await page.locator("#call-overlay").waitFor({ state: "visible" });
    assert.deepEqual(errors, [], system);
    await context.close();
  }

  // The Reconnect button of Slack's Settings → You: the person's own Connections page, signed in.
  {
    const { ACTIVITY_CONNECTIONS_PATH } = await import("../src/web/activity-launch.ts");
    const url = await createAccountActivityUrl({ platform: "slack", userId: SLACK, baseUrl: base, next: ACTIVITY_CONNECTIONS_PATH });
    assert.match(url, /\/activity\/open#[A-Za-z0-9_-]{43}$/, "Reconnect: a sign-in link");
    for (const press of ["first", "second"]) {
      const context = await browser.newContext(), page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(url);
      await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}\/settings\/connections$/);
      assert.equal(new URL(page.url()).origin, base, `Reconnect ${press} press`);
      assert.doesNotMatch(await page.content(), /This private link expired/, `Reconnect ${press} press`);
      await context.close();
    }
  }

  // Whatever the exchange answers, the page leaves only for this origin's session page with
  // plain `call`/`thread` values: a foreign origin, another key, a control character, an
  // oversized or repeated value, a fragment or another path is refused in place.
  const session = "/activity/AAAAAAAAAAAAAAAA";
  const refused = [
    ["a foreign origin", "https://evil.example/activity/AAAAAAAAAAAAAAAA?call=C1"],
    ["a protocol-relative origin", "//evil.example/activity/AAAAAAAAAAAAAAAA"],
    ["an extra query key", `${session}?call=C1&next=https://evil.example`],
    ["a lone extra key", `${session}?redirect=1`],
    ["an encoded control character", `${session}?call=C1%0A`],
    ["a raw control character", `${session}?call=C1\u0001`],
    ["a value over 512 characters", `${session}?call=${"C".repeat(513)}`],
    ["a repeated key", `${session}?call=C1&call=C2`],
    ["a fragment", `${session}?call=C1#x`],
    ["another path", "/activity/AAAAAAAAAAAAAAAA/settings"],
    ["a page below Connections", "/activity/AAAAAAAAAAAAAAAA/settings/connections/new"],
    ["Connections with a query", "/activity/AAAAAAAAAAAAAAAA/settings/connections?x=1"],
    ["Connections with a fragment", "/activity/AAAAAAAAAAAAAAAA/settings/connections#x"],
    ["a short session id", "/activity/AAAA"],
    ["no destination at all", undefined],
  ];
  const context = await browser.newContext(), page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const left: string[] = [];
  let exchanged = 0, asked = 0;
  // A fresh document each time: the same path with only a new fragment would not reload the page.
  const openLink = async () => { await page.goto("about:blank"); await page.goto(`${base}/activity/open#${"a".repeat(43)}`); };
  await context.route("https://evil.example/**", (route: any) => { left.push(route.request().url()); return route.abort(); });
  // One exchange route for the whole test, answering the destination of the case at hand (see
  // steadyRoutes in ui-browser-fixture.ts: a route is never removed while the page runs).
  let destination: string | undefined;
  await page.route("**/activity/exchange", (route: any) => { exchanged++; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ url: destination }) }); });
  for (const [what, answer] of refused) {
    destination = answer;
    await openLink();
    await page.locator("#status").filter({ hasText: FAILED }).waitFor();
    assert.equal(exchanged, ++asked, `${what}: the page asked the exchange`);
    assert.equal(new URL(page.url()).pathname, "/activity/open", `${what}: the page stays put`);
  }
  assert.deepEqual(left, [], "no request ever reached the foreign origin");
  // The same interception with a well-formed answer still navigates, so each refusal above is the check's.
  destination = `${session}?call=${encodeURIComponent(TEAMS_CHANNEL)}&thread=${TEAMS_THREAD}`;
  await openLink();
  await page.waitForURL((url: URL) => url.pathname === session);
  assert.equal(new URL(page.url()).search, `?call=${encodeURIComponent(TEAMS_CHANNEL)}&thread=${TEAMS_THREAD}`);
  await context.close();
});
