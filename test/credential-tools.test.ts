// Self-service credentials (src/gateway/credential-tools.ts): `create_api_token` and
// `create_my_skill_token` mint only in a person's own foreground turn, every creation is announced
// in the thread without its value, and a notice that cannot be posted never hides the result.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.CG_APPROVAL_SECRET = "credential-tools-test-secret";
const load = (name: string) => import(name);
const { ctxFromClaims, createDirectDaemonIpc, DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");
const store = await load("../src/config/store.js");
const apiTokens = await load("../src/gateway/api-tokens.js");
const skillTokens = await load("../src/gateway/skills/tokens.js");
const { register: registerApiTokenTools } = await load("../src/mcp/tools/api-tokens.js");
const { register: registerSkillTools } = await load("../src/mcp/tools/skills.js");
const { RUN_ORIGINS } = await load("../src/engines/contract.js");
const { getDb } = await load("../src/db/index.js");
const { createWebApp } = await load("../src/web/app.js");
const { CREDENTIAL_NOTICE_IPC, credentialOriginRefusal, isPersonForegroundTurn, postCredentialNotice } = await import("../src/gateway/credential-tools.ts");

await store.ensureRoot();
const CHANNEL = "C_CRED_MAIN", THREAD = "1700000000.000900", OWNER = "U_CRED_OWNER";
const entry = await store.upsertChannelEntry(CHANNEL, { name: "cred-main", type: "channel", isDM: false });
await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId: CHANNEL, name: "cred-main", type: "channel", isDM: false }), access: "approved", manageAccess: "admins", platform: "slack" });
await store.setUser(OWNER, { name: "Owner", approved: true, isAdmin: false });

type Handlers = Record<string, (body: any) => unknown>;
const textOf = (result: any): string => result.content.map((part: any) => part.text || "").join("\n");
function toolsFor(claims: Record<string, unknown> = {}, handlers: Handlers = {}) {
  const ctx = ctxFromClaims({ channelId: CHANNEL, slug: entry.slug, authorId: OWNER, threadKey: THREAD, engine: "claude", principalTrusted: true, origin: "slack_foreground", toolset: "full", ...claims },
    { daemon: createDirectDaemonIpc(handlers) });
  const map = new Map<string, (args: any) => Promise<any>>();
  const server = { registerTool: (name: string, _def: unknown, handler: (args: any) => Promise<any>) => map.set(name, handler) };
  registerApiTokenTools(server, ctx);
  registerSkillTools(server, ctx);
  return map;
}
const liveApiTokens = () => apiTokens.listApiTokens({ channelId: CHANNEL }).filter((token: any) => !token.revoked).length;
const liveSkillTokens = () => skillTokens.listUserAccessTokens(OWNER).filter((token: any) => !token.revoked).length;
const noticeFailures = () => getDb().prepare("SELECT data FROM events WHERE event = 'credential_notice_failed'").all().map((row: any) => JSON.parse(row.data || "{}"));

// Every origin a run can carry except the conversation's own chat foreground turn, plus the two
// labels the daemon uses outside the engine contract and a missing one.
const UNATTENDED = [...RUN_ORIGINS.filter((origin: string) => origin !== "slack_foreground"), "approval", "loop_tick", ""];

test("only the conversation's own chat foreground turn by a verified person may mint", () => {
  const base = { createdBy: OWNER, threadKey: THREAD, principalTrusted: true, toolset: "full" };
  for (const [channelId, origin] of [[CHANNEL, "slack_foreground"], ["gchat:spaces/AAA", "googlechat_foreground"], ["teams:19:abc@thread.tacv2", "msteams_foreground"]]) {
    assert.equal(isPersonForegroundTurn({ ...base, channelId, origin }), true, `${origin} in ${channelId}`);
    assert.equal(credentialOriginRefusal({ ...base, channelId, origin }), "");
  }
  for (const origin of UNATTENDED) {
    const refusal = credentialOriginRefusal({ ...base, channelId: CHANNEL, origin });
    assert.match(refusal, /A token can only be created in a turn a person started by writing in this Slack conversation/, `origin "${origin}" is refused`);
    assert.match(refusal, /Nothing was created/);
    assert.match(refusal, /asks for it in a message here/, "says what to do instead");
  }
  assert.match(credentialOriginRefusal({ ...base, channelId: CHANNEL, origin: "schedule" }), /this is a scheduled or looping run/);
  assert.match(credentialOriginRefusal({ ...base, channelId: CHANNEL, origin: "background_agent" }), /this is a background agent/);
  assert.match(credentialOriginRefusal({ ...base, channelId: CHANNEL, origin: "api_foreground" }), /a run started through the HTTP run API/);
  // Another chat system's foreground origin is not this conversation's.
  assert.notEqual(credentialOriginRefusal({ ...base, channelId: CHANNEL, origin: "googlechat_foreground" }), "");
  assert.notEqual(credentialOriginRefusal({ ...base, channelId: "gchat:spaces/AAA", origin: "slack_foreground" }), "");
  // The origin alone is not enough: an unverified author, a reduced tool surface, no thread.
  assert.equal(isPersonForegroundTurn({ ...base, channelId: CHANNEL, origin: "slack_foreground", principalTrusted: false }), false);
  assert.equal(isPersonForegroundTurn({ ...base, channelId: CHANNEL, origin: "slack_foreground", toolset: "memory-review" }), false);
  assert.equal(isPersonForegroundTurn({ ...base, channelId: CHANNEL, origin: "slack_foreground", threadKey: "" }), false);
  assert.equal(isPersonForegroundTurn({ ...base, channelId: CHANNEL, origin: "slack_foreground", createdBy: "" }), false);
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: unattended runs mint neither token, and say why`, async () => {
    const apiBefore = liveApiTokens(), skillBefore = liveSkillTokens();
    for (const origin of UNATTENDED) {
      const notices: any[] = [];
      const tools = toolsFor({ origin, engine }, { [CREDENTIAL_NOTICE_IPC]: (body) => { notices.push(body); return { ok: true }; } });
      for (const name of ["create_api_token", "create_my_skill_token"]) {
        const answer = textOf(await tools.get(name)!({ name: `unattended ${origin}` }));
        assert.match(answer, /A token can only be created in a turn a person started by writing/, `${name} from "${origin}"`);
        assert.doesNotMatch(answer, /cgk_|cgs_/, "no value is returned");
      }
      assert.equal(notices.length, 0, "nothing was created, so nothing is announced");
    }
    assert.equal(liveApiTokens(), apiBefore, "no run API token was minted");
    assert.equal(liveSkillTokens(), skillBefore, "no skill token was minted");
  });

  test(`${engine}: a person's foreground turn mints and the thread is told, without the value`, async () => {
    const notices: any[] = [];
    const tools = toolsFor({ engine }, { [CREDENTIAL_NOTICE_IPC]: (body) => { notices.push(body); return { ok: true }; } });

    const api = textOf(await tools.get("create_api_token")!({ name: `flow ${engine}` }));
    const apiValue = /`(cgk_[A-Za-z0-9_-]+)`/.exec(api)?.[1] || "";
    assert.ok(apiValue, "the run API token is returned once");
    assert.doesNotMatch(api, /could not post its notice/);
    const apiRecord = apiTokens.resolveApiToken(apiValue);
    assert.equal(apiRecord.createdBy, OWNER);
    assert.deepEqual(notices[0], { channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: `flow ${engine}`, id: apiRecord.id });

    const skill = textOf(await tools.get("create_my_skill_token")!({ name: `laptop ${engine}` }));
    const skillValue = /`(cgs_[A-Za-z0-9_-]+)`/.exec(skill)?.[1] || "";
    assert.ok(skillValue, "the skill token is returned once");
    assert.equal(notices[1].kind, "skill_token");
    assert.equal(notices[1].name, `laptop ${engine}`);
    assert.equal(notices[1].createdBy, OWNER);
    assert.equal(notices[1].threadKey, THREAD);

    const crossed = JSON.stringify(notices);
    assert.ok(!crossed.includes(apiValue) && !crossed.includes(skillValue), "a token value never crosses to the notice");

    // Listing and revoking hand out nothing: they keep working from an unattended run.
    const later = toolsFor({ origin: "schedule", engine });
    assert.match(textOf(await later.get("list_api_tokens")!({})), new RegExp(`flow ${engine}`));
    assert.match(textOf(await later.get("revoke_api_token")!({ id: apiRecord.id })), /revoked/);
    assert.equal(apiTokens.resolveApiToken(apiValue), null);
    const listed = textOf(await later.get("list_my_skill_tokens")!({}));
    const skillId = Number(new RegExp(`#(\\d+) \\*\\*laptop ${engine}\\*\\*`).exec(listed)?.[1]);
    assert.ok(skillId, "the skill token is listed from a scheduled run");
    assert.match(textOf(await later.get("revoke_my_skill_token")!({ id: skillId })), /revoked/);
  });
}

test("a notice that cannot be posted is logged and reported, and never hides the token", async () => {
  const before = noticeFailures().length;
  // The chat system refuses the post.
  const refused = toolsFor({}, { [CREDENTIAL_NOTICE_IPC]: () => { throw new Error("channel_not_found"); } });
  const api = textOf(await refused.get("create_api_token")!({ name: "notice refused" }));
  assert.match(api, /`cgk_[A-Za-z0-9_-]+`/, "the token is still returned");
  assert.match(api, /could not post its notice about this token in the thread/);
  // No daemon handler at all (a transport without the service).
  const absent = toolsFor({}, {});
  const skill = textOf(await absent.get("create_my_skill_token")!({ name: "notice absent" }));
  assert.match(skill, /`cgs_[A-Za-z0-9_-]+`/);
  assert.match(skill, /could not post its notice about this token in the thread/);
  const failures = noticeFailures().slice(before);
  assert.equal(failures.length, 2);
  assert.equal(failures[0].kind, "api_token");
  assert.match(failures[0].error, /channel_not_found/);
  assert.equal(failures[1].kind, "skill_token");
  assert.doesNotMatch(JSON.stringify(failures), /cgk_|cgs_/, "the audit row carries no value");
  for (const token of skillTokens.listUserAccessTokens(OWNER).filter((row: any) => !row.revoked)) skillTokens.revokeUserAccessToken(token.id, OWNER);
});

test("the notice names who created which credential, in the thread, on every chat system", async () => {
  const posts: any[] = [];
  const deps = (connector: unknown = { platform: "fake" }) => ({
    post: async (target: unknown, message: Record<string, unknown>) => { posts.push({ target, ...message }); return { messageId: "m1" }; },
    connectorFor: () => connector,
    loadUser: async () => ({ name: "Owner Person" }),
  });

  assert.deepEqual(await postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: "Make flow", id: 12 }, deps()), { ok: true });
  assert.equal(posts[0].conversationId, CHANNEL);
  assert.equal(posts[0].threadKey, THREAD);
  assert.equal(posts[0].ownPost, false);
  assert.match(posts[0].text, new RegExp(`^🔑 <@${OWNER}> created an HTTP run API token for this conversation: “Make flow” \\(#12\\)\\.`));
  assert.match(posts[0].text, /Runs started with it act as them here until it is revoked\./);
  assert.match(posts[0].text, /a channel manager or an admin can revoke it \(`revoke_api_token`\)/);

  await postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "skill_token", name: "work laptop", id: "3" }, deps());
  assert.match(posts[1].text, /created a personal skill catalog token: “work laptop” \(#3\)\./);
  assert.match(posts[1].text, /`revoke_my_skill_token`/);

  // A label is shown as plain words: no mention, broadcast or formatting survives.
  await postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: "<!channel> *urgent* <@U999> `x`\nline two", id: 13 }, deps());
  assert.doesNotMatch(posts[2].text.replace(`<@${OWNER}>`, ""), /[<>*]|\n/);
  assert.match(posts[2].text, /“!channel urgent @U999 x line two”/);

  // Google Chat and Microsoft Teams: the same sentence in the surface's own form, same thread.
  for (const conversationId of ["gchat:spaces/CRED", "teams:19:cred@thread.tacv2"]) {
    posts.length = 0;
    await postCredentialNotice({ channelId: conversationId, threadKey: "thread-9", createdBy: "users/777", kind: "api_token", name: "Make flow", id: 14 }, deps());
    assert.equal(posts[0].conversationId, conversationId);
    assert.equal(posts[0].threadKey, "thread-9");
    assert.match(posts[0].text, /created an HTTP run API token for this conversation: “Make flow” \(#14\)\./);
    assert.doesNotMatch(posts[0].text, /<@/, "no Slack markup on another surface");
  }

  // Refusals the caller logs: not connected, an unknown kind, a chat system that accepted nothing.
  await assert.rejects(postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: "x", id: 1 }, { ...deps(), connectorFor: () => null }), /Slack is not connected/);
  await assert.rejects(postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "password", name: "x", id: 1 }, deps()), /known credential kind/);
  await assert.rejects(postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: "x", id: 1 }, { ...deps(), post: async () => null }), /did not accept the notice/);
});

test("host stdio tools reach the same notice through the daemon's loopback route", async () => {
  assert.ok(DAEMON_IPC_KINDS.includes(CREDENTIAL_NOTICE_IPC));
  const app = createWebApp({ slack: { snapshot: () => ({ status: "disconnected", connected: false }), getClient: () => null } });
  const server: any = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/internal/${CREDENTIAL_NOTICE_IPC}`;
  const body = JSON.stringify({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: "x", id: 1 });
  const forbidden = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-cg-secret": "wrong" }, body });
  assert.equal(forbidden.status, 403);
  // Authenticated, but no chat system is connected in this test: the route answers the refusal
  // the tool then logs, instead of pretending the notice was posted.
  const answered = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-cg-secret": process.env.CG_APPROVAL_SECRET || "" }, body });
  assert.deepEqual(await answered.json(), { ok: false, error: "Slack is not connected" });
});
