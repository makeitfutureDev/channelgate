// The admin dashboard's posture keys through the settings layer (src/web/admin-posture-door.ts):
// the conversation editor's mode, Auto, Clean, network switch, skill model swap and approved
// harnesses are written by the layer's writers on behalf of the signed-in admin session, as the
// same one audited write of the form; a session whose person is no longer an organization admin
// is refused before anything is written. And the membership lock (src/platforms/membership-lock.ts)
// around every access write that was not yet inside it: the Teams and Google Chat settings card
// (one field, or the batch Apply), the Activity page's settings POST, and the admin editor's save.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express, { type Request } from "express";
import { clearTestLicense, ensureTestEnv, testLicenseEnv } from "./helpers.js";
import type { DoorContext, SettingTarget } from "../src/gateway/settings/types.ts";

ensureTestEnv();
Object.assign(process.env, testLicenseEnv("enterprise"));
await import("./fixtures/shipped-model-lists.ts");
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { ADMIN_SESSION_ENDED } = await import("../src/web/admin-runtime-door.ts");
const { withChannelMembershipLock } = await import("../src/platforms/membership-lock.ts");
// The engine takes a full settings context; these tests hand it the parts they exercise.
const { handleGeneral, renderGeneral } = await import("../src/platforms/conversation-settings/general.ts") as unknown as Record<"handleGeneral" | "renderGeneral", (...args: any[]) => Promise<any>>;
const { createTeamsSettingsContext } = await import("../src/platforms/msteams/settings.js");
const { handleGoogleChatSettings } = await import("../src/platforms/googlechat/settings.js");
const { googleChatWorkspaceContext } = await import("../src/platforms/googlechat/workspace-access.js");
const { settingsRoutes } = await import("../src/web/settings-api.ts");
const { ACCESS_WHO } = await import("../src/gateway/settings/access.ts");
const { POSTURE_NETWORK } = await import("../src/gateway/settings/posture.ts");

type Json = Record<string, unknown>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const listener = await new Promise<import("node:http").Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { listener.closeAllConnections(); listener.close(); });
const base = `http://127.0.0.1:${(listener.address() as import("node:net").AddressInfo).port}`;

let serial = 0;
async function conversation(dm: boolean, stored: Json = {}) {
  const id = `${dm ? "D" : "C"}_ADM_PO_${++serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: dm ? "im" : "channel", isDM: dm });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM: dm }), engine: "claude", template: "custom", ...stored });
  return { id, slug: entry.slug, url: dm ? `/dms/${id}` : `/channels/${id}/meta` };
}
const stored = async (slug: string) => (await getChannelMeta(slug)) as Json;
const audit = (channelId: string) => (readEvents as (filter: Json) => Json[])({ limit: 1000 })
  .filter((row) => row.event === "channel_meta_changed" && row.channel === channelId).map((row) => ({ actor: row.actor, source: row.source, keys: [...(row.keys as string[])].sort() }));
async function put(url: string, body: Json, cookie = "") {
  const response = await fetch(base + url, { method: "PUT", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Json };
}
const posture = (meta: Json) => ({ profile: meta.profile, adminMode: Boolean(meta.adminMode), allowBash: Boolean(meta.allowBash), autoMode: Boolean(meta.autoMode), cleanMode: Boolean(meta.cleanMode), allowNetwork: Boolean(meta.allowNetwork), skillRuntimeSwap: Boolean(meta.skillRuntimeSwap) });

/** A signed-in admin session for a person who is an organization admin now. */
async function signedIn(userId: string): Promise<{ cookie: string; accountId: string }> {
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(userId, { name: "Fixture administrator", approved: true, isAdmin: true });
  const account = (ensureUserAdminAccount as (id: string) => { id: string })(userId);
  let cookie = "";
  (createAdminSession as (req: unknown, res: unknown, account: unknown) => void)({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
  assert.match(cookie, /^cg_session=/);
  return { cookie, accountId: account.id };
}

// ── Each posture key through the layer, on both routes ───────────────────────────────────────
const KEYS: { name: string; stored?: Json; body: Json; expect: Json; keys: string[] }[] = [
  { name: "the mode by name", body: { profile: "admin" }, keys: ["adminMode", "allowBash", "profile"],
    expect: { profile: "admin", adminMode: true, allowBash: true, autoMode: false, cleanMode: false, allowNetwork: false, skillRuntimeSwap: false } },
  { name: "Auto in Read-only selects Worker", body: { autoMode: true }, keys: ["allowBash", "autoMode", "profile"],
    expect: { profile: "worker", adminMode: false, allowBash: true, autoMode: true, cleanMode: false, allowNetwork: false, skillRuntimeSwap: false } },
  { name: "Read-only clears Auto", stored: { profile: "worker", allowBash: true, autoMode: true }, body: { profile: "read" }, keys: ["allowBash", "autoMode", "profile"],
    expect: { profile: "read", adminMode: false, allowBash: false, autoMode: false, cleanMode: false, allowNetwork: false, skillRuntimeSwap: false } },
  { name: "Clean", body: { cleanMode: true }, keys: ["cleanMode"],
    expect: { profile: "read", adminMode: false, allowBash: false, autoMode: false, cleanMode: true, allowNetwork: false, skillRuntimeSwap: false } },
  { name: "the network switch", body: { allowNetwork: true }, keys: ["allowNetwork"],
    expect: { profile: "read", adminMode: false, allowBash: false, autoMode: false, cleanMode: false, allowNetwork: true, skillRuntimeSwap: false } },
  { name: "skill model swap", body: { skillRuntimeSwap: true }, keys: ["skillRuntimeSwap"],
    expect: { profile: "read", adminMode: false, allowBash: false, autoMode: false, cleanMode: false, allowNetwork: false, skillRuntimeSwap: true } },
];

for (const item of KEYS) {
  test(`admin editor: ${item.name} is written by the layer, audited once as the console`, async () => {
    for (const dm of [false, true]) {
      const at = await conversation(dm, { profile: "read", ...(item.stored || {}) });
      const saved = await put(at.url, item.body);
      assert.equal(saved.status, 200, `${dm ? "DM" : "channel"}: ${JSON.stringify(saved.body)}`);
      assert.deepEqual(posture(await stored(at.slug)), item.expect, dm ? "DM" : "channel");
      assert.deepEqual(audit(at.id), [{ actor: "admin-ui", source: "admin-ui", keys: item.keys }], dm ? "DM" : "channel");
    }
  });
}

test("admin editor: the approved-harness lock is the policy writer's, its malformed value refused in the editor's words", async () => {
  for (const dm of [false, true]) {
    const at = await conversation(dm);
    assert.equal((await put(at.url, { approvedEngines: ["claude"] })).status, 200);
    assert.deepEqual((await stored(at.slug)).approvedEngines, ["claude"]);
    assert.deepEqual(audit(at.id), [{ actor: "admin-ui", source: "admin-ui", keys: ["approvedEngines"] }]);
    const bad = await put(at.url, { approvedEngines: "claude" });
    assert.equal(bad.status, 400);
    assert.deepEqual((await stored(at.slug)).approvedEngines, ["claude"], "nothing written");
    assert.equal(audit(at.id).length, 1);
  }
});

test("admin editor: a signed-in admin's save names that account; once the person is only a channel manager, the same save is refused and nothing is written", async () => {
  const userId = "U_ADM_PO_DEMOTED";
  const { cookie, accountId } = await signedIn(userId);
  for (const dm of [false, true]) {
    const at = await conversation(dm, { profile: "read", manageAccess: "custom", managers: [userId] });
    assert.equal((await put(at.url, { cleanMode: true }, cookie)).status, 200);
    assert.deepEqual(audit(at.id), [{ actor: `admin:${accountId}`, source: "admin-ui", keys: ["cleanMode"] }]);
  }
  // Demoted: the person still manages the channel, which on a chat door does not turn the
  // network on (an organization admin's); the console's session is no longer an admin's.
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(userId, { isAdmin: false });
  for (const dm of [false, true]) {
    const at = await conversation(dm, { profile: "read", manageAccess: "custom", managers: [userId] });
    const before = await stored(at.slug);
    for (const body of [{ allowNetwork: true }, { profile: "admin" }, { autoMode: true }, { approvedEngines: ["codex"] }]) {
      const refused = await put(at.url, body, cookie);
      assert.equal(refused.status, 403, JSON.stringify(body));
      assert.equal(refused.body.error, ADMIN_SESSION_ENDED);
    }
    assert.deepEqual(await stored(at.slug), before, "nothing written");
    assert.deepEqual(audit(at.id), [], "nothing audited");
  }
});

test("admin editor without Enterprise: turning skill model swap on or changing the approved harnesses is refused 403 in the entitlement's words, and nothing is written", async () => {
  const at = await conversation(false, { approvedEngines: ["claude"] });
  const before = await stored(at.slug);
  clearTestLicense();
  try {
    for (const [body, words] of [[{ skillRuntimeSwap: true }, /Skill-specific engine and model switching requires an active Enterprise license\./], [{ approvedEngines: null }, /approved harnesses requires an active Enterprise license\./]] as const) {
      const refused = await put(at.url, body);
      assert.equal(refused.status, 403, JSON.stringify(body));
      assert.match(String(refused.body.error), words);
    }
  } finally {
    Object.assign(process.env, testLicenseEnv("enterprise"));
  }
  assert.deepEqual(await stored(at.slug), before, "nothing written");
  assert.deepEqual(audit(at.id), [], "nothing audited");
});

// ── The membership lock on the remaining access doors ────────────────────────────────────────
/** Starts `write` while the conversation's membership lock is held; it must wait for the release. */
async function waitsForTheLock(channelId: string, write: () => Promise<unknown>, done: () => Promise<boolean>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const holder = withChannelMembershipLock(channelId, () => held);
  const writing = write();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await done(), false, "the write waited for the lock");
  release();
  await holder;
  await writing;
  assert.equal(await done(), true, "the write ran once the lock was released");
}

async function teamsConversation({ batch = false } = {}) {
  const channelId = `teams:19:lock-${++serial}@thread.v2`, owner = `29:lock-admin-${serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(channelId, { name: `Lock ${serial}`, platform: "msteams", type: "channel" });
  const meta = { channelId, isDM: false, platform: "msteams", engine: "claude", access: "approved", manageAccess: "admins" };
  await saveChannelMeta(entry.slug, meta);
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(owner, { approved: true, isAdmin: true });
  const members = [{ id: owner, name: "Admin" }];
  const connector = { botId: "28:bot", api: { listMembers: async () => members } };
  const state = { message: { userId: owner, conversationId: channelId }, sessionKey: "1234", entry, meta };
  const ctx = createTeamsSettingsContext(state, { connector, batch, authorize: async () => ({ entry, meta: await getChannelMeta(entry.slug), members }) });
  return { channelId, slug: entry.slug, ctx };
}

test("Teams settings card: one access field waits for the conversation's membership lock", async () => {
  const at = await teamsConversation();
  await waitsForTheLock(at.channelId,
    () => handleGeneral("settings.access", { field: "access", access_access: "admins" }, at.ctx, {}),
    async () => (await stored(at.slug)).access === "admins");
});

test("Teams settings window: an Apply to channel that changes access waits for the lock", async () => {
  const at = await teamsConversation({ batch: true });
  // The card as shown: the runtime inputs are sent back unchanged beside the changed access choice.
  const ui = {
    text: (text: string) => ({ type: "TextBlock", text }), heading: (text: string) => ({ type: "TextBlock", text }),
    choice: (id: string, label: string, value: string, choices: unknown[]) => ({ type: "Input.ChoiceSet", id, label, value, choices }),
    execute: (title: string, verb: string, data = {}) => ({ type: "Action.Execute", title, verb, data }),
    buttons: (actions: unknown[]) => ({ type: "ActionSet", actions }),
  };
  await (at.ctx as unknown as { authorize(): Promise<unknown> }).authorize();
  const { body } = await renderGeneral(at.ctx, ui, { batch: true }) as { body: { id?: string; value?: string }[] };
  const shown = Object.fromEntries(body.filter((row) => row.id?.startsWith("channel_")).map((row) => [row.id, row.value ?? ""]));
  await waitsForTheLock(at.channelId,
    () => handleGeneral("settings.runtime.apply", { scope: "channel", ...shown, access_access: "none" }, at.ctx, ui),
    async () => (await stored(at.slug)).access === "none");
});

test("Google Chat settings card: one access field waits for the conversation's membership lock", async () => {
  const channelId = `gchat:spaces/lock-${++serial}`, owner = `lock-admin-${serial}@example.com`, resource = `users/lock-admin-${serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(channelId, { name: `Lock ${serial}`, platform: "googlechat", type: "channel" });
  const meta = { channelId, platform: "googlechat", engine: "claude", access: "approved", manageAccess: "admins" };
  await saveChannelMeta(entry.slug, meta);
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(owner, { approved: true, isAdmin: true, googleChatUserName: resource });
  const connector = { botUserId: "users/bot", api: { listMembers: async () => [{ id: resource, name: "Admin" }] } };
  const state = { message: { conversationId: channelId, userId: owner }, entry, meta, sessionKey: "lock-session" };
  const options = { connector, authorize: googleChatWorkspaceContext };
  await waitsForTheLock(channelId,
    () => handleGoogleChatSettings("settings.access", { field: "access", access_access: "admins" }, state, "opaque-state", options),
    async () => ((await stored(entry.slug)).access === "admins"));
});

test("Activity settings POST: an access change waits for the membership lock; a posture change does not take it", async () => {
  const target: SettingTarget = { channelId: "C_ADM_PO_ACTIVITY", slug: "activity-lock", sessionKey: "root" };
  const door = { door: "activity", source: "activity", surface: "private", actor: { accountId: "U1", principal: "person", trusted: true }, admission: async () => {} } as DoorContext;
  const calls: string[] = [];
  const service = {
    describeSettings: async () => [],
    settingOptions: async () => [],
    changeSettings: async (request: { changes: { key: string }[] }) => { calls.push(request.changes.map((change) => change.key).join(",")); return { ok: true, changes: [], notices: [] }; },
  };
  const page = express();
  page.use("/page", settingsRoutes(async (_req: Request) => ({ target, door }), service as never));
  const server = page.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/page/settings`;
  const post = (key: string, value: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "channel", changes: [{ key, value }] }) });
  try {
    await waitsForTheLock(target.channelId!, () => post(ACCESS_WHO, "admins"), async () => calls.includes(ACCESS_WHO));
    // A posture change is not an access change: it does not wait on the lock.
    let release!: () => void;
    const holder = withChannelMembershipLock(target.channelId, () => new Promise<void>((resolve) => { release = resolve; }));
    assert.equal((await post(POSTURE_NETWORK, true)).status, 200);
    assert.ok(calls.includes(POSTURE_NETWORK));
    release();
    await holder;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("admin editor: a save naming access settings waits for the membership lock; one that does not, does not", async () => {
  const at = await conversation(false);
  await waitsForTheLock(at.id, () => put(at.url, { access: "admins" }), async () => (await stored(at.slug)).access === "admins");
  let release!: () => void;
  const holder = withChannelMembershipLock(at.id, () => new Promise<void>((resolve) => { release = resolve; }));
  assert.equal((await put(at.url, { cleanMode: true })).status, 200);
  assert.equal((await stored(at.slug)).cleanMode, true);
  release();
  await holder;
});
