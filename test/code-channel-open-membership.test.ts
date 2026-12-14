// Opening a Slack code channel while the gateway re-verifies Slack membership after a reconnect.
// The approval created the channel and saved its record, then failed at the folder step: the
// membership gate (gateway/channel-membership.js) knew nothing of a channel made seconds ago, and
// the record had inherited the origin's own "pending" stamp. The card said the action could not
// start and no `code_channel_opened` event was written. The bot created the channel, so it is a
// member: openCodeChannel now records and confirms that, and only for the channel it created.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, patchChannelMeta, getChannelEntry, defaultChannelMeta } = await load("../src/config/store.js");
const { workspaceFolder } = await load("../src/config/paths.js");
const { effectiveWorkDir } = await load("../src/gateway/folders.js");
const { getDb } = await load("../src/db/index.js");
const { invalidateSlackMembership, assertChannelMembership, isMembershipUnverifiedError } = await load("../src/gateway/channel-membership.js");
const { inheritedCodeChannelMeta } = await load("../src/gateway/code-channels.js");
const slackCc = await load("../src/slack/code-channels.js");

type Loose = Record<string, any>;
const REQUESTER = "U_CCM_REQ";
let sequence = 0;

async function origin() {
  const channelId = `C_CCM_ORIGIN_${++sequence}`;
  const name = `#ccm-origin-${sequence}`;
  const entry = await upsertChannelEntry(channelId, { name, type: "channel", isDM: false, platform: "slack" });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name, type: "channel", isDM: false }), platform: "slack", botMembership: "member" });
  mkdirSync(workspaceFolder(entry.slug, "slack"), { recursive: true });
  return { channelId, slug: entry.slug as string };
}

// A stub Slack Web API answering like Slack for the calls openCodeChannel makes.
function fakeSlack(codeId: string, { onCreate = () => {} }: { onCreate?: () => void } = {}) {
  return async (method: string) => {
    if (method === "agents.conversations.create") { onCreate(); return { ok: true, channel_id: codeId }; }
    if (method === "conversations.info") return { ok: true, channel: { id: codeId, name: codeId.toLowerCase(), is_private: false } };
    return { ok: true };
  };
}

async function open(from: { channelId: string; slug: string }, codeId: string, api: (method: string) => Promise<Loose>) {
  const originMeta = await getChannelMeta(from.slug);
  return slackCc.openCodeChannel({
    originChannelId: from.channelId, originSlug: from.slug, originMeta, originDir: effectiveWorkDir(from.slug, originMeta),
    originThreadTs: "1700000000.000100", originMessageTs: "1700000000.000100", requesterId: REQUESTER, task: "Fix the export", mode: "in_place",
  }, { api });
}

const openedEvents = (codeId: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'code_channel_opened'").all() as Loose[])
  .filter((row) => JSON.parse(row.data || "{}").codeChannel === codeId);

test("a code channel opened while membership is re-verified after a reconnect opens, is logged and is confirmed", async () => {
  const from = await origin();
  invalidateSlackMembership(); // a Slack reconnect: nothing is verified until the pass reaches it
  // The reconnect's preparation stamps every known Slack conversation, the origin included.
  await patchChannelMeta(from.slug, { botMembership: "pending" });
  const codeId = "C_CCM_CODE_1";
  const result = await open(from, codeId, fakeSlack(codeId));
  assert.equal(result.channelId, codeId);
  assert.equal(openedEvents(codeId).length, 1, "the open is recorded");
  const entry = await getChannelEntry(codeId);
  const meta = await getChannelMeta(entry.slug);
  assert.equal(meta.botMembership, "member", "the record is the code channel's own, not the origin's pending stamp");
  assert.equal(meta.archived, false);
  assert.doesNotThrow(() => assertChannelMembership(meta), "the channel the bot created is confirmed");

  // A channel the bot did not create is still refused in the same state.
  const other = await origin();
  const otherMeta = await getChannelMeta(other.slug);
  assert.throws(() => assertChannelMembership(otherMeta), (error: unknown) => isMembershipUnverifiedError(error));
  assert.throws(() => assertChannelMembership({ ...otherMeta, botMembership: "member" }), (error: unknown) => isMembershipUnverifiedError(error));
});

test("a reconnect between reading the epoch and the create is not papered over", async () => {
  const from = await origin();
  invalidateSlackMembership();
  const codeId = "C_CCM_CODE_2";
  // The connection drops again while Slack creates the channel: that reconnect's own pass decides it.
  await assert.rejects(open(from, codeId, fakeSlack(codeId, { onCreate: () => { invalidateSlackMembership(); } })),
    (error: unknown) => isMembershipUnverifiedError(error));
  assert.equal(openedEvents(codeId).length, 0);
});

test("a code channel keeps its own membership state when the origin is re-projected onto it", () => {
  const originMeta = { channelId: "C_O", botMembership: "pending", archived: true, archivedReason: "agent_removed", archivedAt: "2026-12-14T00:00:00Z" };
  const fresh = inheritedCodeChannelMeta(originMeta, { channelId: "C_CODE", codeChannel: { originSlug: "o" } });
  for (const field of ["botMembership", "archived", "archivedReason", "archivedAt"]) assert.equal(field in fresh, false, `${field} is not inherited`);
  const own = inheritedCodeChannelMeta(originMeta, { channelId: "C_CODE", codeChannel: { originSlug: "o" }, botMembership: "member", archived: false });
  assert.equal(own.botMembership, "member");
  assert.equal(own.archived, false);
});
