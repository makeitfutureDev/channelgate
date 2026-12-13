// `my_conversations` `list` gives the model the numbers instead of a page to count. Asked "what is
// open / what is waiting on me", both engines grouped the (at most 20) rows and stated counts they
// computed themselves, wrongly ("Idle (17)" naming 18; "eight" where there were nine). The
// conversation service now returns the count per status of EVERY match, computed by the same
// function as the Activity page's counters, and the tool says them in one line.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { activityFeedWindow } = await load("../src/web/activity.js");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { conversationCounts } = await import("../src/gateway/conversation-counts.ts");
const { countsLine } = await import("../src/mcp/tools/my-conversations.ts");

// 44 open (3 waiting, 1 working, 40 idle) and 5 done: more than a page of 20 can show.
const STATUSES = [...Array(3).fill("waiting"), "working", ...Array(40).fill("idle"), ...Array(5).fill("done")];
const ROWS = STATUSES.map((status, i) => ({ channel_id: i % 2 ? "C_WORK" : "C_SALES", thread_ts: `${100 + i}.000001`, title: `Thread ${i}`,
  channelName: i % 2 ? "#c_work" : "#c_sales", status, last_message_ms: 10_000 + i }));

function service(rows = ROWS) {
  return createConversationService({
    runner: async () => ({ content: "", engine: "claude" }), queue: createRunQueue(), record: async () => {},
    post: async () => ({ messageId: "1.1" }), progress: () => null, directory: async () => null, deliver: async () => {},
    access: async () => ({ user: { approved: true, isAdmin: false }, allows: () => true }),
    snapshot: async (_client: unknown, _owner: string, requested: any) => ({
      rows: rows.filter((row) => requested.filter === "all-statuses" || (requested.filter === "all" ? row.status !== "done" : row.status === requested.filter)),
    }),
    channelThreads: async (_client: unknown, _owner: string, _channel: string, requested: any) => ({
      rows: rows.filter((row) => row.channel_id === "C_WORK" && (requested.filter === "all-statuses" || (requested.filter === "all" ? row.status !== "done" : row.status === requested.filter))),
    }),
  });
}
const me = { client: {}, userId: "U_MINE", name: "Tiberiu", workspaceId: "T_WORK", botUserId: "U_BOT" };

beforeEach(async () => {
  for (const table of ["channels", "channel_meta"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu" });
  await upsertChannelEntry("C_WORK", { name: "#c_work", type: "channel" });
  await saveChannelMeta((await getChannelEntry("C_WORK")).slug, { access: "approved" });
});

test("the service counts every match by status, not only the page it returns", async () => {
  const open = await service().list(me, { limit: 20 });
  assert.equal(open.conversations.length, 20);
  assert.equal(open.total, 44);
  assert.deepEqual(open.counts, { active: 44, open: 44, waiting: 3, working: 1, error: 0, idle: 40, later: 0, done: 0, hidden: 0 });

  const all = await service().list(me, { status: "all", limit: 8 });
  assert.equal(all.total, 49);
  assert.equal(all.counts.done, 5);
  assert.equal(all.counts.idle, 40);

  const waiting = await service().list(me, { status: "waiting" });
  assert.deepEqual([waiting.total, waiting.counts.waiting, waiting.counts.idle], [3, 3, 0], "the counts follow the filter");

  const channel = await service().list(me, { everything: true, channelId: "C_WORK", limit: 5 });
  const expected = ROWS.filter((row) => row.channel_id === "C_WORK" && row.status !== "done");
  assert.equal(channel.total, expected.length);
  assert.equal(channel.counts.idle, expected.filter((row) => row.status === "idle").length, "a channel-wide search counts too");
});

test("the Activity page's counters are the same function: the two can never disagree", () => {
  const rows = [
    ...ROWS.map((row) => ({ status: row.status, lastMessageMs: row.last_message_ms })),
    { status: "later", lastMessageMs: 1 }, { status: "done", dismissed: true, lastMessageMs: 2 }, { status: "idle", hidden: true, lastMessageMs: 3 },
  ];
  assert.deepEqual(activityFeedWindow(rows).counts, conversationCounts(rows));
  assert.deepEqual(conversationCounts(rows), { active: 49, open: 45, waiting: 3, working: 1, error: 0, idle: 40, later: 1, done: 6, hidden: 1 });
});

test("the tool states the total and the count per status in one line", () => {
  const counts = conversationCounts(ROWS.filter((row) => row.status !== "done"));
  assert.equal(countsLine({ total: 44, counts }, "open"), "44 open in total: 3 waiting, 1 working, 40 idle.");
  assert.equal(countsLine({ total: 49, counts: conversationCounts(ROWS) }, "all"), "49 in total: 3 waiting, 1 working, 40 idle, 5 done.");
  assert.equal(countsLine({ total: 3, counts: { waiting: 3 } }, "waiting"), "3 waiting in total.");
  assert.equal(countsLine({ total: 9 }, "open"), "9 open in total.", "an older daemon without counts: the total alone");
  assert.equal(countsLine({ total: 4, counts: { idle: 3 } }, "open"), "4 open in total: 3 idle, 1 other.", "the parts always add up to the total");
  assert.equal(countsLine({}, "open"), "");
});
