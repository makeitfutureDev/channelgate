// Slack's conversation access as an adapter service (src/slack/workspace-access.ts), and the two
// core callers that used to reach Slack's folder for it (src/web/app.js file links,
// src/gateway/question-access.js):
//   • slackWorkspaceContext gives the SAME outcome as the old fileExplorerContext body (kept below,
//     verbatim, as LEGACY) for admins, approved and unapproved people, removed members, direct
//     messages, a stale grant and a custom purpose;
//   • the Slack adapter's workspaceAccess has the Teams/Google Chat shape and always re-reads the
//     roster, a decided "no" carrying code access_refused;
//   • the browser file links (download, upload) and question access behave alike on Slack, Teams and
//     Google Chat for a member, a non-member and an unreadable roster, each in its own words.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.CG_BIND_HOST = "127.0.0.1";
delete process.env.ADMIN_PASSWORD;

const store = await import("../src/config/store.js");
const { isAuthorized } = await import("../src/gateway/modes.js");
const { channelFileRoot } = await import("../src/gateway/channel-file-root.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { listConversationMemberIds } = await import("../src/slack/members.js");
const { slackWorkspaceContext, FILE_EXPLORER_PURPOSE } = await import("../src/slack/workspace-access.ts");
const { fileExplorerContext } = await import("../src/slack/app.js");
const { platformService } = await import("../src/platforms/registry.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { assertQuestionAccess } = await import("../src/gateway/question-access.js");
const { createWebApp } = await import("../src/web/app.js");
type Mint = (grant: Record<string, string>) => string;
const createFileDownloadGrantUrl = (await import("../src/web/file-download.js")).createFileDownloadGrantUrl as Mint;
const createFileUploadGrantUrl = (await import("../src/web/file-upload.js")).createFileUploadGrantUrl as Mint;

type Client = { conversations: { members: (args: { channel: string }) => Promise<{ members: string[] }> } };

// The body of src/slack/app.js fileExplorerContext before it moved, verbatim.
async function LEGACY(client: unknown, { channelId, userId, expectedSlug = "", verifyMembership = false, purpose = { expired: "This channel file explorer expired. Open it again with the 📂 button on a reply.", denied: "You're not authorized to browse files in this channel." } }: { channelId: string; userId: string; expectedSlug?: string; verifyMembership?: boolean; purpose?: { expired: string; denied: string } }) {
  const entry = await store.getChannelEntry(channelId);
  if (!entry || (expectedSlug && entry.slug !== expectedSlug)) throw new Error(purpose.expired);
  const meta = await store.getChannelMeta(entry.slug);
  if (!meta) throw new Error("This channel isn't registered with the gateway yet.");
  const userIsAdmin = await store.isAdmin(userId);
  const userIsApproved = await store.isApproved(userId);
  if (!isAuthorized(meta, userId, Boolean(meta.isDM), { isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
    throw new Error(purpose.denied);
  }
  if (verifyMembership && !meta.isDM) {
    const members = await listConversationMemberIds(client, channelId);
    if (!members.includes(userId)) throw new Error("You are no longer a member of this channel.");
  }
  return { entry, meta, userIsAdmin, userIsApproved, root: channelFileRoot(entry.slug, meta) };
}

const rosters = new Map<string, string[]>();
const failing = new Set<string>();
const reads: string[] = [];
const slackClient: Client = { conversations: { members: async ({ channel }) => {
  reads.push(channel);
  if (failing.has(channel)) throw new Error("ratelimited");
  return { members: rosters.get(channel) || [] };
} } };
const listMembers = (platform: string) => async (id: string) => {
  reads.push(id);
  if (failing.has(id)) throw new Error("roster unavailable");
  return (rosters.get(id) || []).map((member) => ({ id: member }));
};
const liveConnector = (platform: string) => ({ capabilities: { buttons: true, modals: true, questionForms: true, scheduledQuestionForms: true }, api: { listMembers: listMembers(platform) } });
registerTransport("msteams", { getConnector: () => liveConnector("msteams") });
registerTransport("googlechat", { getConnector: () => liveConnector("googlechat") });
test.after(() => { unregisterTransport("msteams"); unregisterTransport("googlechat"); });

await store.setUser("U_ADMIN", { name: "Admin", approved: true, isAdmin: true });
await store.setUser("U_APPROVED", { name: "Approved", approved: true });
await store.setUser("U_UNAPPROVED", { name: "Unapproved", approved: false, isAdmin: false });
await store.setUser("U_LEFT", { name: "Left", approved: true });

let counter = 0;
const ROOT_ID = { slack: (n: number, dm: boolean) => `${dm ? "D" : "C"}_WS${n}`, msteams: (n: number) => `teams:19:ws${n}@thread.tacv2`, googlechat: (n: number) => `gchat:spaces/ws${n}` };
async function conversation(platform: "slack" | "msteams" | "googlechat", { isDM = false, writable = false, members = ["U_ADMIN", "U_APPROVED"] } = {}) {
  const channelId = platform === "slack" ? ROOT_ID.slack(++counter, isDM) : ROOT_ID[platform](++counter);
  const type = isDM ? "im" : "channel";
  const entry = await store.upsertChannelEntry(channelId, { name: `ws-${counter}`, platform, type, isDM });
  const meta = { ...store.defaultChannelMeta({ channelId, name: entry.name, platform, type, isDM }), access: "approved", ...(writable ? { allowBash: true } : {}) };
  await store.saveChannelMeta(entry.slug, meta);
  const dir = effectiveWorkDir(entry.slug, await store.getChannelMeta(entry.slug));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "report.txt"), "quarterly numbers\n");
  // A roster lists a conversation's members by the id each chat system's API returns.
  const rosterId = platform === "slack" ? channelId : channelId.replace(/^[a-z]+:/, "");
  rosters.set(rosterId, members);
  return { channelId, slug: entry.slug, rosterId };
}

const outcome = async (run: () => Promise<{ entry: { slug: string }; meta: { isDM?: boolean }; userIsAdmin: boolean; userIsApproved: boolean; root: unknown }>) => {
  try {
    const { entry, meta, userIsAdmin, userIsApproved, root } = await run();
    return { ok: { slug: entry.slug, isDM: Boolean(meta.isDM), userIsAdmin, userIsApproved, root: JSON.stringify(root) } };
  } catch (error) { return { error: (error as Error).message }; }
};

test("slackWorkspaceContext decides exactly as the old fileExplorerContext did", async () => {
  const channel = await conversation("slack");
  const dm = await conversation("slack", { isDM: true, members: ["U_APPROVED"] });
  const restricted = await conversation("slack");
  await store.patchChannelMeta(restricted.slug, { access: "admins" });
  const purpose = { expired: "Secrets expired.", denied: "No secrets for you." };
  const cases = [];
  for (const target of [channel, dm, restricted]) {
    for (const userId of ["U_ADMIN", "U_APPROVED", "U_UNAPPROVED", "U_LEFT"]) {
      for (const verifyMembership of [false, true]) {
        cases.push({ channelId: target.channelId, userId, verifyMembership });
        cases.push({ channelId: target.channelId, userId, verifyMembership, expectedSlug: "someone-elses" });
        cases.push({ channelId: target.channelId, userId, verifyMembership, expectedSlug: target.slug, purpose });
        cases.push({ channelId: target.channelId, userId, verifyMembership, expectedSlug: "someone-elses", purpose });
      }
    }
  }
  cases.push({ channelId: "C_NEVER_REGISTERED", userId: "U_ADMIN", verifyMembership: true });
  const seen = new Set<string>();
  for (const args of cases) {
    const legacy = await outcome(() => LEGACY(slackClient, args));
    const moved = await outcome(() => slackWorkspaceContext({ channelId: args.channelId, ownerId: args.userId, slug: args.expectedSlug || "" },
      { client: slackClient, verifyMembership: args.verifyMembership, ...(args.purpose ? { purpose: args.purpose } : {}) }));
    const wrapper = await outcome(() => fileExplorerContext(slackClient, args));
    assert.deepEqual(moved, legacy, JSON.stringify(args));
    assert.deepEqual(wrapper, legacy, JSON.stringify(args));
    seen.add(legacy.error || "ok");
  }
  // The matrix reached every outcome, not only the happy path.
  assert.deepEqual([...seen].sort(), [
    "No secrets for you.", "Secrets expired.", "This channel file explorer expired. Open it again with the 📂 button on a reply.",
    "You are no longer a member of this channel.", "You're not authorized to browse files in this channel.", "ok",
  ].sort());
  assert.deepEqual(FILE_EXPLORER_PURPOSE, { expired: "This channel file explorer expired. Open it again with the 📂 button on a reply.", denied: "You're not authorized to browse files in this channel." });
});

test("Slack's workspaceAccess has the Teams and Google Chat shape and always reads the roster", async () => {
  const shapes: Record<string, string[]> = {};
  for (const platform of ["slack", "msteams", "googlechat"] as const) {
    const target = await conversation(platform);
    const access = platformService(target.channelId.startsWith("teams:") ? "msteams" : target.channelId.startsWith("gchat:") ? "googlechat" : "slack", "workspaceAccess");
    reads.length = 0;
    const context = await access({ channelId: target.channelId, ownerId: "U_APPROVED", slug: target.slug }, { client: slackClient });
    assert.deepEqual(reads, [target.rosterId], `${platform} re-reads its roster`);
    assert.ok(context.root && context.entry.slug === target.slug && context.meta && context.userId === "U_APPROVED" && context.userIsAdmin === false, platform);
    assert.ok(context.members.some((member: { id: string }) => member.id === "U_APPROVED"), platform);
    shapes[platform] = ["entry", "meta", "members", "root", "userId", "userIsAdmin"].filter((key) => Object.hasOwn(context, key));
    // A decided "no" is told apart from an unreadable roster the same way everywhere.
    await assert.rejects(access({ channelId: target.channelId, ownerId: "U_LEFT", slug: target.slug }, { client: slackClient }),
      (error: Error & { code?: string }) => error.code === "access_refused");
    failing.add(target.rosterId);
    await assert.rejects(access({ channelId: target.channelId, ownerId: "U_APPROVED", slug: target.slug }, { client: slackClient }),
      (error: Error & { code?: string }) => error.code !== "access_refused");
    failing.delete(target.rosterId);
  }
  assert.deepEqual(shapes.slack, shapes.msteams);
  assert.deepEqual(shapes.slack, shapes.googlechat);
  // The Slack client also arrives as a connector (question forms) or a connector wrapping one.
  const target = await conversation("slack");
  const access = platformService("slack", "workspaceAccess");
  for (const options of [{ connector: slackClient }, { connector: { client: slackClient } }]) {
    reads.length = 0;
    await access({ channelId: target.channelId, ownerId: "U_APPROVED", slug: target.slug }, options);
    assert.deepEqual(reads, [target.channelId]);
  }
  await assert.rejects(access({ channelId: target.channelId, ownerId: "U_APPROVED", slug: target.slug }, {}),
    /^Error: Slack is disconnected; reconnect the gateway and try again\.$/);
});

test("browser file links: member, non-member and unreadable roster on all three chat systems", async (t) => {
  let slackConnected = true;
  const app = createWebApp({ slack: { snapshot: () => ({ connected: slackConnected }), getClient: () => (slackConnected ? slackClient : null) } } as never);
  const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const text = async (response: Response) => (await response.text()).replace(/&#39;/g, "'");
  const download = async (target: { channelId: string; slug: string }, ownerId: string) =>
    fetch(createFileDownloadGrantUrl({ baseUrl: base, channelId: target.channelId, slug: target.slug, ownerId, relative: "report.txt" }));
  const upload = async (target: { channelId: string; slug: string }, ownerId: string) =>
    fetch(createFileUploadGrantUrl({ baseUrl: base, channelId: target.channelId, slug: target.slug, ownerId }), { redirect: "manual" });
  const WORDS = {
    slack: { left: "You are no longer a member of this channel.", readOnly: "Uploading is no longer enabled for you in this channel mode." },
    msteams: { left: "Teams conversation membership could not be confirmed.", readOnly: "This workspace is read-only for you." },
    googlechat: { left: "Google Chat space membership could not be confirmed.", readOnly: "This workspace is read-only for you." },
  };
  for (const platform of ["slack", "msteams", "googlechat"] as const) {
    const target = await conversation(platform);
    const member = await download(target, "U_APPROVED");
    assert.equal(member.status, 200, platform);
    assert.equal(await member.text(), "quarterly numbers\n", platform);
    const left = await download(target, "U_LEFT");
    assert.equal(left.status, 403, platform);
    assert.equal(await text(left), WORDS[platform].left, platform);
    failing.add(target.rosterId);
    assert.equal((await download(target, "U_APPROVED")).status, 403, `${platform}: an unreadable roster is not a yes`);
    failing.delete(target.rosterId);
    // A link that writes needs a mode that lets this person edit, refused in the chat system's words.
    const readOnly = await upload(target, "U_APPROVED");
    assert.equal(readOnly.status, 403, platform);
    assert.match(await text(readOnly), new RegExp(WORDS[platform].readOnly.replace(/\./g, "\\.")), platform);
    const writable = await conversation(platform, { writable: true });
    assert.equal((await upload(writable, "U_APPROVED")).status, 303, platform);
    assert.equal((await upload(writable, "U_LEFT")).status, 403, platform);
  }
  // A Slack direct message proves its owner by the conversation itself, as the explorer did.
  const dm = await conversation("slack", { isDM: true, members: [] });
  reads.length = 0;
  assert.equal((await download(dm, "U_APPROVED")).status, 200);
  assert.deepEqual(reads, []);
  // Slack disconnected: the link says so, in the words of the page it came from.
  slackConnected = false;
  const target = await conversation("slack");
  const offline = await download(target, "U_APPROVED");
  assert.equal(offline.status, 403);
  assert.equal(await offline.text(), "Slack is disconnected; reconnect the gateway and reopen the file preview.");
  assert.match(await text(await upload(target, "U_APPROVED")), /Slack is disconnected; reconnect the gateway and reopen the uploader\./);
});

test("question access: member, non-member and unreadable roster on all three chat systems", async () => {
  for (const platform of ["slack", "msteams", "googlechat"] as const) {
    const target = await conversation(platform);
    const record = (authorId: string) => ({ channelId: target.channelId, slug: target.slug, authorId });
    // Slack hands its Web API client; Teams and Google Chat hand their connector.
    const client = platform === "slack" ? slackClient : liveConnector(platform);
    const meta = await assertQuestionAccess(record("U_APPROVED"), client);
    assert.equal(meta.channelId, target.channelId, platform);
    await assert.rejects(assertQuestionAccess(record("U_LEFT"), client), /^Error: Only current conversation members can answer these questions\.$/, platform);
    failing.add(target.rosterId);
    await assert.rejects(assertQuestionAccess(record("U_APPROVED"), client),
      /^Error: Conversation membership could not be confirmed right now\. Try again in a moment\.$/, platform);
    failing.delete(target.rosterId);
  }
  // A Slack direct message's roster is read for question forms, as before: only its members answer.
  const dm = await conversation("slack", { isDM: true, members: ["U_APPROVED"] });
  reads.length = 0;
  await assertQuestionAccess({ channelId: dm.channelId, slug: dm.slug, authorId: "U_APPROVED" }, slackClient);
  assert.deepEqual(reads, [dm.channelId]);
  await assert.rejects(assertQuestionAccess({ channelId: dm.channelId, slug: dm.slug, authorId: "U_ADMIN" }, slackClient),
    /Only current conversation members can answer these questions\./);
});
