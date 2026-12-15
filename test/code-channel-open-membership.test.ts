// Opening a Slack code channel while the gateway re-verifies Slack membership after a reconnect.
//
// First defect: the approval created the channel and saved its record, then failed at the folder
// step: the membership gate (gateway/channel-membership.js) knew nothing of a channel made seconds
// ago, and the record had inherited the origin's own "pending" stamp. The bot created the channel,
// so it is a member: openCodeChannel records and confirms that, and only for the channel it created.
//
// Second defect (live, after that fix): the approval was given at the instant Slack reconnected.
// The reconnect started a new membership epoch between the open reading the epoch and confirming
// the new channel, so the confirmation was discarded by design and nothing waited for the
// reconnect's own pass: the open failed on the membership gate while the pass, a moment later,
// confirmed the channel. The card said "could not start", yet the channel, its record and its
// worktree existed and a first turn ran there. The open now waits for the pass to decide the
// channel (and decides it from Slack itself when the pass never saw it); one that still fails
// after Slack created the channel archives it, says so, and nothing runs in it.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, patchChannelMeta, getChannelEntry, defaultChannelMeta } = await load("../src/config/store.js");
const { workspaceFolder } = await load("../src/config/paths.js");
const { effectiveWorkDir, ensureChannelFolder } = await load("../src/gateway/folders.js");
const { getDb } = await load("../src/db/index.js");
const {
  invalidateSlackMembership, assertChannelMembership, isMembershipUnverifiedError, confirmSlackMembership, settleSlackMembership, slackMembershipEpoch,
} = await load("../src/gateway/channel-membership.js");
const { inheritedCodeChannelMeta } = await load("../src/gateway/code-channels.js");
const { agentPresentPatch, agentRemovedPatch } = await load("../src/gateway/conversation-presence.ts");
const { createBotMembershipRecovery } = await load("../src/slack/bot-membership.js");
const slackCc = await load("../src/slack/code-channels.js");

type Loose = Record<string, any>;
type Api = (method: string, payload?: Loose) => Promise<Loose>;
const REQUESTER = "U_CCM_REQ";
let sequence = 0;
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

async function origin() {
  const channelId = `C_CCM_ORIGIN_${++sequence}`;
  const name = `#ccm-origin-${sequence}`;
  const entry = await upsertChannelEntry(channelId, { name, type: "channel", isDM: false, platform: "slack" });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name, type: "channel", isDM: false }), platform: "slack", botMembership: "member" });
  mkdirSync(workspaceFolder(entry.slug, "slack"), { recursive: true });
  return { channelId, slug: entry.slug as string, name };
}

// A stub Slack Web API answering like Slack for the calls openCodeChannel makes. `member` is what
// conversations.info says about the bot's own membership of the new channel.
function fakeSlack(codeId: string, { onCreate = () => {}, member = true }: { onCreate?: () => void; member?: boolean } = {}) {
  const calls: string[] = [];
  const api: Api = async (method) => {
    calls.push(method);
    if (method === "agents.conversations.create") { onCreate(); return { ok: true, channel_id: codeId }; }
    if (method === "conversations.info") return { ok: true, channel: { id: codeId, name: codeId.toLowerCase(), is_private: false, is_member: member, is_archived: false } };
    return { ok: true };
  };
  return { api, calls };
}

async function open(from: { channelId: string; slug: string }, codeId: string, api: Api, options: Loose = {}) {
  const originMeta = await getChannelMeta(from.slug);
  return slackCc.openCodeChannel({
    originChannelId: from.channelId, originSlug: from.slug, originMeta, originDir: effectiveWorkDir(from.slug, originMeta),
    originThreadTs: "1700000000.000100", originMessageTs: "1700000000.000100", requesterId: REQUESTER, task: "Fix the export", mode: "in_place",
  }, { api, ...options });
}

const openedEvents = (codeId: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'code_channel_opened'").all() as Loose[])
  .filter((row) => JSON.parse(row.data || "{}").codeChannel === codeId);
const codeMeta = async (codeId: string) => {
  const entry = await getChannelEntry(codeId);
  return entry ? { slug: entry.slug as string, meta: await getChannelMeta(entry.slug) } : null;
};

test("a code channel opened while membership is re-verified after a reconnect opens, is logged and is confirmed", async () => {
  const from = await origin();
  const epoch = invalidateSlackMembership(); // a Slack reconnect: nothing is verified until the pass reaches it
  // The reconnect's preparation stamps every known Slack conversation, the origin included; the
  // pass then confirms the origin while the open waits for it.
  await patchChannelMeta(from.slug, { botMembership: "pending" });
  const codeId = "C_CCM_CODE_1";
  const opening = open(from, codeId, fakeSlack(codeId).api);
  await tick();
  await patchChannelMeta(from.slug, agentPresentPatch());
  confirmSlackMembership(from.channelId, epoch);
  const result = await opening;
  assert.equal(result.channelId, codeId);
  assert.equal(openedEvents(codeId).length, 1, "the open is recorded");
  const { meta } = (await codeMeta(codeId))!;
  assert.equal(meta.botMembership, "member", "the record is the code channel's own, not the origin's pending stamp");
  assert.equal(meta.archived, false);
  assert.doesNotThrow(() => assertChannelMembership(meta), "the channel the bot created is confirmed");

  // A channel the bot did not create is still refused in the same state.
  const other = await origin();
  const otherMeta = await getChannelMeta(other.slug);
  assert.throws(() => assertChannelMembership(otherMeta), (error: unknown) => isMembershipUnverifiedError(error));
  assert.throws(() => assertChannelMembership({ ...otherMeta, botMembership: "member" }), (error: unknown) => isMembershipUnverifiedError(error));
});

// The live interleaving, with the real membership pass (src/slack/bot-membership.js): the gateway
// is connected and verified; the approval's open reads the epoch; Slack reconnects while Slack
// creates the channel; the reconnect's pass lists the bot's conversations (the new one included)
// and reaches the new record a moment later.
test("an open that runs while the reconnect's membership pass is in flight waits for the pass and completes", async (t) => {
  const from = await origin();
  const codeId = "C_CCM_CODE_LIVE";
  const rows = async () => {
    const out = [{ slug: from.slug, channelId: from.channelId, meta: await getChannelMeta(from.slug) }];
    const code = await codeMeta(codeId);
    if (code?.meta) out.push({ slug: code.slug, channelId: codeId, meta: code.meta });
    return out;
  };
  let created = false;
  const client = {
    users: {
      conversations: async () => {
        if (!created) return { ok: true, channels: [{ id: from.channelId, name: from.name.slice(1) }], response_metadata: { next_cursor: "" } };
        // Slack lists the channel it just created; the pass reads the listing after the open saved its record.
        while (!(await codeMeta(codeId))?.meta?.codeChannel) await new Promise((resolve) => { setTimeout(resolve, 5); });
        return { ok: true, channels: [{ id: from.channelId, name: from.name.slice(1) }, { id: codeId, name: codeId.toLowerCase() }], response_metadata: { next_cursor: "" } };
      },
    },
  };
  const recovery = createBotMembershipRecovery({
    slack: { getClient: () => client, snapshot: () => ({ connected: true }) },
    channels: rows, patch: patchChannelMeta, rename: async () => false, log: () => {}, retryMs: 60_000, intervalMs: 60_000,
  });
  t.after(() => recovery.stop());
  // Connected and verified before the approval.
  await recovery.invalidate();
  await recovery.reconcile();
  let pass: Promise<unknown> = Promise.resolve();
  const slack = fakeSlack(codeId, { onCreate: () => {
    // Slack reconnects at the instant of the approval: a new epoch and the reconnect's own pass.
    created = true;
    void recovery.invalidate();
    pass = recovery.reconcile();
  } });
  const result = await open(from, codeId, slack.api);
  await pass;
  assert.equal(result.channelId, codeId);
  assert.equal(openedEvents(codeId).length, 1, "the open is recorded");
  const { meta } = (await codeMeta(codeId))!;
  assert.equal(meta.botMembership, "member");
  assert.doesNotThrow(() => assertChannelMembership(meta));
  assert.ok(!slack.calls.includes("agents.conversations.archive"), "nothing is undone");
});

test("a reconnect's pass that never saw the new channel: the open confirms it from Slack itself", async () => {
  const from = await origin();
  invalidateSlackMembership();
  settleSlackMembership(slackMembershipEpoch());
  await patchChannelMeta(from.slug, agentPresentPatch());
  confirmSlackMembership(from.channelId);
  const codeId = "C_CCM_CODE_2";
  // The connection drops again while Slack creates the channel, and that reconnect's pass
  // completes before the new record exists (so it decided nothing about it).
  const slack = fakeSlack(codeId, { onCreate: () => { settleSlackMembership(invalidateSlackMembership()); } });
  const result = await open(from, codeId, slack.api);
  assert.equal(result.channelId, codeId);
  assert.equal(openedEvents(codeId).length, 1);
  const { meta } = (await codeMeta(codeId))!;
  assert.doesNotThrow(() => assertChannelMembership(meta), "Slack's own answer for the current connection confirms it");
});

test("an origin the reconnect's pass finds gone refuses the open before anything is created", async () => {
  const from = await origin();
  const epoch = invalidateSlackMembership();
  await patchChannelMeta(from.slug, { botMembership: "pending" });
  const codeId = "C_CCM_CODE_3";
  const slack = fakeSlack(codeId);
  const opening = open(from, codeId, slack.api);
  await tick();
  // The pass: the bot was removed from the origin while the connection was down.
  await patchChannelMeta(from.slug, agentRemovedPatch());
  settleSlackMembership(epoch);
  await assert.rejects(opening, (error: Error) => /archived because the bot was removed/.test(error.message));
  assert.ok(!slack.calls.includes("agents.conversations.create"), "no Slack channel is created");
  assert.equal(await getChannelEntry(codeId), null, "no record is created");
  assert.equal(openedEvents(codeId).length, 0);
});

test("an open that still fails after Slack created the channel archives it, says so, and nothing runs there", async () => {
  const from = await origin();
  invalidateSlackMembership();
  settleSlackMembership(slackMembershipEpoch());
  await patchChannelMeta(from.slug, agentPresentPatch());
  confirmSlackMembership(from.channelId);
  const codeId = "C_CCM_CODE_4";
  // A reconnect during the create, and Slack then says the bot is not in the new channel.
  const slack = fakeSlack(codeId, { member: false, onCreate: () => { settleSlackMembership(invalidateSlackMembership()); } });
  await assert.rejects(open(from, codeId, slack.api), (error: Error) => {
    assert.match(error.message, /Slack created the code channel #c_ccm_code_4/);
    assert.match(error.message, /It has been archived/);
    assert.doesNotMatch(error.message, /<#/);
    return true;
  });
  assert.ok(slack.calls.includes("agents.conversations.archive"), "the created Slack channel is archived");
  assert.equal(openedEvents(codeId).length, 0);
  const { slug, meta } = (await codeMeta(codeId))!;
  assert.equal(meta.archived, true);
  assert.ok(meta.codeChannel.openFailed, "the record says the open failed");
  assert.ok(meta.codeChannel.archivedAt);
  // A message there (a held one replayed, a kickoff, a reply) meets a refusal, also when a later
  // sweep finds the channel open in Slack again.
  await assert.rejects(ensureChannelFolder(slug, meta), { code: "channel_archived" });
  await patchChannelMeta(slug, agentPresentPatch());
  confirmSlackMembership(codeId);
  await assert.rejects(ensureChannelFolder(slug, await getChannelMeta(slug)), (error: Error & { code?: string }) =>
    error.code === "channel_archived" && /could not be opened/.test(error.message));
});

test("a code channel keeps its own membership state when the origin is re-projected onto it", () => {
  const originMeta = { channelId: "C_O", botMembership: "pending", archived: true, archivedReason: "agent_removed", archivedAt: "2026-12-14T00:00:00Z" };
  const fresh = inheritedCodeChannelMeta(originMeta, { channelId: "C_CODE", codeChannel: { originSlug: "o" } });
  for (const field of ["botMembership", "archived", "archivedReason", "archivedAt"]) assert.equal(field in fresh, false, `${field} is not inherited`);
  const own = inheritedCodeChannelMeta(originMeta, { channelId: "C_CODE", codeChannel: { originSlug: "o" }, botMembership: "member", archived: false });
  assert.equal(own.botMembership, "member");
  assert.equal(own.archived, false);
});
