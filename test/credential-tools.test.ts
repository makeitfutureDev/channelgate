// Self-service credentials (src/gateway/credential-tools.ts, src/mcp/tools/credentials.ts):
// `add_credential` with type `api_token` or `skill_token` mints only in a person's own foreground
// turn, every creation is announced in the thread without its value, and a notice that cannot be
// posted never hides the result. Each type is created, listed and removed as the owner, a manager,
// another member, the run API principal and another conversation's agent; a minted value appears
// once and never in a list; the gate lets each of these three types through for its author with
// no card, as none of the nine tools they replace was gated (the public link and secret types are
// gated per type: test/secrets-tool.test.js, test/credential-links-secrets.test.ts).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
process.env.CG_APPROVAL_SECRET = "credential-tools-test-secret";
// Never the host's real SSH access directory: an unconfigured scratch one, so no key is exported.
process.env.CHANNELGATE_SSH_DIR = tempDir("cg-cred-ssh-");
const load = (name: string) => import(name);
const { ctxFromClaims, createDirectDaemonIpc, DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");
const store = await load("../src/config/store.js");
const apiTokens = await load("../src/gateway/api-tokens.js");
const skillTokens = await load("../src/gateway/skills/tokens.js");
const { register: registerCredentialTools } = await load("../src/mcp/tools/credentials.ts");
const { RUN_ORIGINS } = await load("../src/engines/contract.js");
const { getDb } = await load("../src/db/index.js");
const { createWebApp } = await load("../src/web/app.js");
const { CREDENTIAL_NOTICE_IPC, credentialOriginRefusal, isPersonForegroundTurn, postCredentialNotice } = await import("../src/gateway/credential-tools.ts");
const { API_PRINCIPAL, agentPrincipal } = await load("../src/config/api-principal.js");
const { GATEWAY_TOOL_NAMES } = await load("../src/gateway/mcp-catalog.js");
const { retiredCall, retiredTool } = await import("../src/mcp/tool-names.ts");
const { GATE_CONTEXTS, gatePlaneFor, readGateBase } = await import("./fixtures/gate-decision-matrix.ts");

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
  registerCredentialTools(server, ctx);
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
      for (const type of ["api_token", "skill_token"]) {
        const answer = textOf(await tools.get("add_credential")!({ type, name: `unattended ${origin}` }));
        assert.match(answer, /A token can only be created in a turn a person started by writing/, `${type} from "${origin}"`);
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

    const api = textOf(await tools.get("add_credential")!({ type: "api_token", name: `flow ${engine}` }));
    const apiValue = /`(cgk_[A-Za-z0-9_-]+)`/.exec(api)?.[1] || "";
    assert.ok(apiValue, "the run API token is returned once");
    assert.doesNotMatch(api, /could not post its notice/);
    const apiRecord = apiTokens.resolveApiToken(apiValue);
    assert.equal(apiRecord.createdBy, OWNER);
    assert.deepEqual(notices[0], { channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "api_token", name: `flow ${engine}`, id: apiRecord.id });

    const skill = textOf(await tools.get("add_credential")!({ type: "skill_token", name: `laptop ${engine}` }));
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
    assert.match(textOf(await later.get("list_credentials")!({ type: "api_token" })), new RegExp(`flow ${engine}`));
    assert.match(textOf(await later.get("remove_credential")!({ type: "api_token", id: apiRecord.id })), /revoked/);
    assert.equal(apiTokens.resolveApiToken(apiValue), null);
    const listed = textOf(await later.get("list_credentials")!({ type: "skill_token" }));
    const skillId = Number(new RegExp(`#(\\d+) \\*\\*laptop ${engine}\\*\\*`).exec(listed)?.[1]);
    assert.ok(skillId, "the skill token is listed from a scheduled run");
    assert.match(textOf(await later.get("remove_credential")!({ type: "skill_token", id: skillId })), /revoked/);
  });
}

test("a notice that cannot be posted is logged and reported, and never hides the token", async () => {
  const before = noticeFailures().length;
  // The chat system refuses the post.
  const refused = toolsFor({}, { [CREDENTIAL_NOTICE_IPC]: () => { throw new Error("channel_not_found"); } });
  const api = textOf(await refused.get("add_credential")!({ type: "api_token", name: "notice refused" }));
  assert.match(api, /`cgk_[A-Za-z0-9_-]+`/, "the token is still returned");
  assert.match(api, /could not post its notice about this token in the thread/);
  // No daemon handler at all (a transport without the service).
  const absent = toolsFor({}, {});
  const skill = textOf(await absent.get("add_credential")!({ type: "skill_token", name: "notice absent" }));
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
  assert.match(posts[0].text, /a channel manager or an admin can revoke it \(`remove_credential`\)/);

  await postCredentialNotice({ channelId: CHANNEL, threadKey: THREAD, createdBy: OWNER, kind: "skill_token", name: "work laptop", id: "3" }, deps());
  assert.match(posts[1].text, /created a personal skill catalog token: “work laptop” \(#3\)\./);
  assert.match(posts[1].text, /its owner can revoke it \(`remove_credential`\)/);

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

// ── The three credential tools, per type and per principal ─────────────────────────────────────

const MATRIX = "C_CRED_MATRIX", MANAGER = "U_CRED_MANAGER", MEMBER = "U_CRED_MEMBER";
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGL94yuutmsHOUH3doi4E7xZXvtMROqyt4ckprx0On+ test@example";
const ED25519_FP = "SHA256:uu2wi/CXuJwBs7vrtrw3rqatzf9bPK9N04v6FHuLccQ";
const ECDSA = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBB7xGqVLgj/wDYYZaRR/XjlTDkK//RHq86D7nTfr7jfTv3EWwkmYiOBTi1t7BPKtJGRr75Ua0G3CRby2IJ3oh8c= laptop";
const matrixEntry = await store.upsertChannelEntry(MATRIX, { name: "cred-matrix", type: "channel", isDM: false });
await store.saveChannelMeta(matrixEntry.slug, { ...store.defaultChannelMeta({ channelId: MATRIX, name: "cred-matrix", type: "channel", isDM: false }),
  access: "approved", manageAccess: "custom", managers: [MANAGER], platform: "slack" });
await store.setUser(MANAGER, { name: "Manager", approved: true, isAdmin: false });
await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });

// Who calls: the owner, a manager of this conversation, another member, the run API principal and
// another conversation's agent — each in this conversation's own foreground turn.
const PRINCIPALS: Record<string, Record<string, unknown>> = {
  owner: { authorId: OWNER },
  manager: { authorId: MANAGER },
  member: { authorId: MEMBER },
  api: { authorId: API_PRINCIPAL, principalTrusted: false, origin: "api_foreground" },
  agent: { authorId: agentPrincipal("other-channel"), principalTrusted: false, origin: "agent_message" },
};
const answers: string[] = [];
async function call(who: string, tool: string, args: Record<string, unknown>) {
  const tools = toolsFor({ channelId: MATRIX, slug: matrixEntry.slug, ...PRINCIPALS[who] }, { [CREDENTIAL_NOTICE_IPC]: () => ({ ok: true }) });
  const answer = textOf(await tools.get(tool)!(args));
  answers.push(answer);
  return answer;
}

test("api_token: the owner creates, lists and revokes; a manager sees and revokes any; nobody else does", async () => {
  const created = await call("owner", "add_credential", { type: "api_token", name: "matrix flow" });
  const value = /`(cgk_[A-Za-z0-9_-]+)`/.exec(created)?.[1] || "";
  assert.ok(value, "the value is returned once, to the owner");
  assert.match(created, /Copy it now — it is shown only this once and the gateway keeps no copy/, "today's wording");
  assert.match(created, /Revoke it any time with `remove_credential` \(type `api_token`\)/);
  // The text the reply must carry is framed and complete: the token, the curl example and the
  // revoke line all sit between the two rules (live QA CREDENTIAL-TOOLS-01).
  const relayed = /Tell the person exactly this in your reply[^\n]*\n-----\n([\s\S]*)\n-----$/.exec(created)?.[1] || "";
  assert.ok(relayed.includes(value), "the token is inside the text for the person");
  assert.match(relayed, /curl /);
  assert.match(relayed, /Revoke it any time with `remove_credential`/);
  assert.equal(created.split(value).length - 1, 2, "the token appears only in the block: once alone, once in the curl example");
  const id = apiTokens.resolveApiToken(value).id;

  assert.match(await call("owner", "list_credentials", { type: "api_token" }), /Your API tokens in this conversation:[\s\S]*matrix flow/);
  assert.match(await call("manager", "list_credentials", { type: "api_token" }), /API tokens of this conversation:[\s\S]*matrix flow/, "a manager sees every token here");
  assert.match(await call("member", "list_credentials", { type: "api_token" }), /You have no API tokens in this conversation\. `add_credential` with type `api_token` makes one\./);
  for (const who of ["api", "agent"]) {
    assert.match(await call(who, "add_credential", { type: "api_token", name: "x" }), /Only a person working in this conversation/, who);
    assert.match(await call(who, "list_credentials", { type: "api_token" }), /Only a person working in this conversation/, who);
    assert.match(await call(who, "remove_credential", { type: "api_token", id }), /Only a person working in this conversation/, who);
  }
  assert.match(await call("member", "remove_credential", { type: "api_token", id }), /Only the token's owner/);
  assert.ok(apiTokens.resolveApiToken(value), "still live");
  assert.match(await call("manager", "remove_credential", { type: "api_token", id }), new RegExp(`Token #${id} \`matrix flow\` revoked`), "a manager revokes another person's token");
  assert.equal(apiTokens.resolveApiToken(value), null);

  const own = /`(cgk_[A-Za-z0-9_-]+)`/.exec(await call("owner", "add_credential", { type: "api_token", name: "matrix own" }))?.[1] || "";
  assert.match(await call("owner", "remove_credential", { type: "api_token", id: apiTokens.resolveApiToken(own).id }), /revoked/, "the owner revokes their own");
  for (const token of [value, own]) assert.equal(answers.filter((answer) => answer.includes(token)).length, 1, "a minted value is in exactly one answer: the one that made it");
});

test("skill_token: only its owner creates, lists and revokes it; a manager has no reach over it", async () => {
  const created = await call("owner", "add_credential", { type: "skill_token", name: "matrix laptop" });
  const value = /`(cgs_[A-Za-z0-9_-]+)`/.exec(created)?.[1] || "";
  assert.ok(value, "the value is returned once, to the owner");
  assert.match(created, /copy it now, it is not shown again/, "today's wording");
  assert.match(created, /Revoke it any time with remove_credential \(type skill_token\)/);
  const id = Number(/\(id (\d+)\)/.exec(created)?.[1]);

  assert.match(await call("owner", "list_credentials", { type: "skill_token" }), new RegExp(`#${id} \\*\\*matrix laptop\\*\\*`));
  for (const who of ["manager", "member"]) {
    assert.doesNotMatch(await call(who, "list_credentials", { type: "skill_token" }), /matrix laptop/, `${who} never sees another person's skill token`);
    assert.match(await call(who, "remove_credential", { type: "skill_token", id }), /🚫/, `${who} cannot revoke it`);
  }
  for (const who of ["api", "agent"]) {
    assert.match(await call(who, "add_credential", { type: "skill_token", name: "x" }), /Only an approved person can mint a personal skill token/, who);
    assert.match(await call(who, "list_credentials", { type: "skill_token" }), /Only an approved person has personal skill tokens/, who);
    assert.match(await call(who, "remove_credential", { type: "skill_token", id }), /Only an approved person has personal skill tokens/, who);
  }
  assert.equal(skillTokens.listUserAccessTokens(OWNER).find((row: any) => row.id === id)?.revoked, false, "still live");
  assert.match(await call("owner", "remove_credential", { type: "skill_token", id }), new RegExp(`Token #${id} \\*\\*matrix laptop\\*\\* is revoked`));
  assert.equal(answers.filter((answer) => answer.includes(value)).length, 1, "a minted value is in exactly one answer: the one that made it");
});

test("ssh_key: a person registers, lists and removes only their own public key", async () => {
  assert.match(await call("owner", "add_credential", { type: "ssh_key", public_key: "-----BEGIN OPENSSH PRIVATE KEY-----" }), /PRIVATE key/, "never a private key");
  const added = await call("owner", "add_credential", { type: "ssh_key", public_key: ED25519, label: "matrix mac" });
  assert.match(added, /Registered your ED25519 key \*\*SHA256:/);
  assert.match(added, /not set up for SSH access yet/, "the scratch directory is not configured: nothing is exported");
  assert.match(await call("member", "add_credential", { type: "ssh_key", public_key: ECDSA }), /Registered your ECDSA key/, "another member registers their own");
  for (const who of ["api", "agent"]) {
    assert.match(await call(who, "add_credential", { type: "ssh_key", public_key: ED25519 }), /Only a user allowed in this channel can register an SSH key/, who);
  }
  assert.match(await call("owner", "list_credentials", { type: "ssh_key" }), /matrix mac/);
  for (const who of ["manager", "member", "api", "agent"]) {
    assert.doesNotMatch(await call(who, "list_credentials", { type: "ssh_key" }), /matrix mac/, `${who} never sees another person's key`);
    assert.match(await call(who, "remove_credential", { type: "ssh_key", id: ED25519_FP }), /No key of yours matches that fingerprint or id|No user context/, `${who} cannot remove it`);
  }
  assert.match(await call("owner", "remove_credential", { type: "ssh_key", id: ED25519_FP }), /✅ Removed your key SHA256:/);
  assert.match(await call("owner", "list_credentials", { type: "ssh_key" }), /no registered SSH key[\s\S]*add_credential \(type ssh_key\)/);
  assert.ok(answers.every((answer) => !answer.includes(ED25519.split(" ")[1]) && !answer.includes(ECDSA.split(" ")[1])), "a key's body is never said back");
});

test("list_credentials without a type lists every type, by name only, and never a value", async () => {
  const api = /`(cgk_[A-Za-z0-9_-]+)`/.exec(await call("owner", "add_credential", { type: "api_token", name: "all flow" }))?.[1] || "";
  const skill = /`(cgs_[A-Za-z0-9_-]+)`/.exec(await call("owner", "add_credential", { type: "skill_token", name: "all laptop" }))?.[1] || "";
  await call("owner", "add_credential", { type: "ssh_key", public_key: ED25519, label: "all mac" });
  const all = await call("owner", "list_credentials", {});
  assert.match(all, /\*\*HTTP run API tokens of this conversation\*\* \(`api_token`\):\nYour API tokens in this conversation:[\s\S]*all flow/);
  assert.match(all, /\*\*Personal skill catalog tokens\*\* \(`skill_token`\):\n[\s\S]*all laptop/);
  assert.match(all, /\*\*SSH keys\*\* \(`ssh_key`\):\n[\s\S]*all mac/);
  assert.match(all, new RegExp(`…${api.slice(-4)}`), "an API token by its last four characters");
  assert.ok(!all.includes(api) && !all.includes(skill) && !all.includes(ED25519.split(" ")[1]), "no value, no key body");
  // Every refusal of each type, said once per type, and still no value.
  const refused = await call("api", "list_credentials", {});
  assert.match(refused, /Only a person working in this conversation/);
  assert.match(refused, /Only an approved person has personal skill tokens/);
  for (const token of [api, skill]) assert.equal(answers.filter((answer) => answer.includes(token)).length, 1);
});

test("a call is checked against its type's own fields, in words, before anything is changed", async () => {
  const apiBefore = apiTokens.listApiTokens({ channelId: MATRIX }).length;
  assert.match(await call("owner", "add_credential", { type: "password", name: "x" }), /`add_credential` has no type `password`\. Its types: `api_token`, `skill_token`, `ssh_key`, `public_link`, `secret`\. Nothing was changed\./);
  assert.match(await call("owner", "add_credential", { type: "api_token", public_key: ED25519 }), /`add_credential` with type `api_token`: `name`: .*; `public_key` is not an argument of this type\. It takes `name`\. Nothing was changed\./);
  assert.match(await call("owner", "add_credential", { type: "ssh_key", name: "x" }), /`name` is not an argument of this type[\s\S]*It takes `public_key`, `label`/);
  assert.match(await call("owner", "remove_credential", { type: "api_token", id: "twelve" }), /`remove_credential` with type `api_token`: `id`: a token's id is its number from list_credentials\. It takes `id`\. Nothing was changed\./);
  assert.match(await call("owner", "remove_credential", { type: "skill_token", id: "1.5" }), /`remove_credential` with type `skill_token`: `id`: a token's id is its number/);
  // The number sent as text (the published schema allows text for `id`) is the number: it reaches the handler.
  assert.match(await call("owner", "remove_credential", { type: "api_token", id: "999999" }), /No such token in this conversation/);
  assert.match(await call("owner", "remove_credential", { type: "ssh_key", id: 12 }), /`remove_credential` with type `ssh_key`: `id`: /);
  assert.match(await call("owner", "list_credentials", { name: "x" }), /`list_credentials` takes only `type`/);
  assert.match(await call("owner", "list_credentials", { type: "api_token", scope: "all" }), /`scope` is not an argument of this type/);
  assert.match(await call("owner", "change_credential", { type: "api_token", name: "x" }), /`change_credential` has no type `api_token`\. Its types: `secret`\. Nothing was changed\./);
  assert.equal(apiTokens.listApiTokens({ channelId: MATRIX }).length, apiBefore, "nothing was created");
});

test("the three tools are named in the allow-list, automatic for these types, and stand for the nine retired names", async () => {
  const NEW = ["list_credentials", "add_credential", "remove_credential"];
  const OLD: Record<string, [string, Record<string, unknown>, Record<string, unknown>]> = {
    create_api_token: ["add_credential", { name: "n" }, { name: "n", type: "api_token" }],
    list_api_tokens: ["list_credentials", {}, { type: "api_token" }],
    revoke_api_token: ["remove_credential", { id: 3 }, { id: 3, type: "api_token" }],
    create_my_skill_token: ["add_credential", { name: "n" }, { name: "n", type: "skill_token" }],
    list_my_skill_tokens: ["list_credentials", {}, { type: "skill_token" }],
    revoke_my_skill_token: ["remove_credential", { id: 4 }, { id: 4, type: "skill_token" }],
    add_my_ssh_key: ["add_credential", { public_key: "ssh-ed25519 AAAA", label: "l" }, { public_key: "ssh-ed25519 AAAA", label: "l", type: "ssh_key" }],
    list_my_ssh_keys: ["list_credentials", {}, { type: "ssh_key" }],
    remove_my_ssh_key: ["remove_credential", { key: ED25519_FP }, { id: ED25519_FP, type: "ssh_key" }],
  };
  for (const name of NEW) assert.ok(GATEWAY_TOOL_NAMES.includes(name), `${name} is named`);
  for (const [old, [tool, args, mapped]] of Object.entries(OLD)) {
    assert.ok(!GATEWAY_TOOL_NAMES.includes(old), `${old} is no longer named`);
    assert.equal(retiredTool(old)?.tool, tool);
    assert.deepEqual(retiredCall(old, args)?.args, mapped, old);
    // An old call can never choose another type.
    assert.equal(retiredCall(old, { ...args, type: "api_token" })?.args.type, mapped.type, `${old}: the type is fixed`);
  }
  // Gate equivalence: none of the nine older tools had a gate entry or a frozen gate decision.
  // The new tools gate per type (for the public link and secret types); for these three types the
  // gate lets anyone through with no card and no precheck, in every kind of conversation, as no
  // gate at all did. The listing has no entry.
  const { gateAuthz, gateEntryFor } = await load("../src/mcp/gateway-server.js");
  const base = readGateBase();
  for (const old of Object.keys(OLD)) assert.ok(!base.some((row: any) => row.tool === old), `${old} had no gate decision`);
  for (const context of GATE_CONTEXTS) {
    const plane = await gatePlaneFor(context);
    assert.equal(plane.has("list_credentials"), false, `${context.name}: list_credentials is not gated`);
    for (const old of Object.keys(OLD)) assert.equal(plane.has(old), false, `${context.name}: ${old} has no entry`);
    for (const [old, [tool, args]] of Object.entries(OLD)) {
      if (tool === "list_credentials") continue;
      const mapped = retiredCall(old, args)!.args;
      const entry = gateEntryFor(plane.get(tool), mapped);
      assert.equal(gateAuthz(entry, mapped), "any", `${context.name}: ${old}`);
      assert.equal(await entry.details(mapped), null, `${context.name}: ${old} posts no card`);
      assert.equal(typeof entry.precheck === "function" ? await entry.precheck(mapped) : "", "", `${context.name}: ${old} is never refused by the gate`);
    }
  }
});

test("a credential tool's progress line names its type and label, never a key or token", async () => {
  const { toolTarget } = await load("../src/engines/stream.js");
  assert.equal(toolTarget("mcp__gateway__add_credential", { type: "api_token", name: "Make flow" }), "api_token Make flow");
  assert.equal(toolTarget("mcp__gateway__add_credential", { type: "ssh_key", public_key: ED25519, label: "mac" }), "ssh_key");
  assert.equal(toolTarget("mcp__gateway__remove_credential", { type: "skill_token", id: 7 }), "skill_token 7");
  assert.equal(toolTarget("mcp__gateway__list_credentials", { type: "ssh_key" }), "ssh_key");
});

test("Codex shows a credential tool call with the same label as Claude Code, never a value", async () => {
  const { createCodexProgressState, progressFromCodexEvent } = await import("../src/engines/codex-events.ts");
  const { toolTarget } = await load("../src/engines/stream.js");
  const state = createCodexProgressState();
  const call = (type: string, item: Record<string, unknown>) => progressFromCodexEvent({ type, item: { id: "item_9", type: "mcp_tool_call", server: "gateway", tool: "add_credential", ...item } } as never, state);
  // `codex exec --json` carries the arguments as an object or a JSON string; both read the same.
  const started = call("item.started", { arguments: JSON.stringify({ type: "api_token", name: "QA flow" }), status: "in_progress" });
  assert.deepEqual(started?.event, { kind: "tool_use", id: "item_9", name: "mcp__gateway__add_credential", target: "api_token QA flow" });
  assert.equal(started?.event?.target, toolTarget("mcp__gateway__add_credential", { type: "api_token", name: "QA flow" }));
  // The completed item may omit its arguments: the started call's target is kept for it.
  const ended = call("item.completed", { status: "completed" });
  assert.deepEqual(ended?.event, { kind: "tool_result", id: "item_9", name: "mcp__gateway__add_credential", target: "api_token QA flow", status: "completed" });
  // A secret's value is never part of the label.
  const VALUE = "sk-live-should-never-show-0123456789";
  const secret = progressFromCodexEvent({ type: "item.started", item: { id: "item_10", type: "mcp_tool_call", server: "gateway", tool: "add_credential", arguments: { type: "secret", name: "LS_KEY", value: VALUE } } } as never, state);
  assert.equal((secret?.event as { target?: string } | undefined)?.target, "secret LS_KEY");
  assert.ok(!JSON.stringify(secret).includes(VALUE));
});

test("a listing that shows masked forms ends by saying to pass them on as shown; an empty one does not", async () => {
  const { MASKED_FORMS_LINE } = await load("../src/mcp/tools/credentials.ts");
  const tools = toolsFor();
  const minted = textOf(await tools.get("add_credential")!({ type: "api_token", name: "masked form check" }));
  assert.match(minted, /masked form check/);
  const listed = textOf(await tools.get("list_credentials")!({ type: "api_token" }));
  assert.match(listed, /#\d+ `masked form check` \([\w-]+…[\w-]{4}\)/);
  assert.ok(listed.trimEnd().endsWith(MASKED_FORMS_LINE), listed);
  assert.match(MASKED_FORMS_LINE, /not secret: pass each one on exactly as shown, next to its number or name/);
  const overview = textOf(await tools.get("list_credentials")!({}));
  assert.equal(overview.split(MASKED_FORMS_LINE).length, 2, "the overview carries the line once, at its end");
  const member = "U_CRED_MASK_MEMBER";
  await store.setUser(member, { name: "Mask Member", approved: true, isAdmin: false });
  const empty = textOf(await toolsFor({ authorId: member }).get("list_credentials")!({ type: "api_token" }));
  assert.doesNotMatch(empty, /masked forms/);
  // The listing's own words say the masked form is what tells two credentials apart.
  let description = "";
  registerCredentialTools({ registerTool: (name: string, def: { description?: string }) => { if (name === "list_credentials") description = def.description || ""; } }, {} as never);
  assert.match(description, /masked forms it does show \(prefix…last four, …last four, a key's fingerprint\) are safe to repeat/);
  assert.match(description, /`api_token`: [^\n]*masked form \(prefix…last four\), never the value/);
});
