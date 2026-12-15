// Snapshot of what Slack shows when a message arrives in a busy thread (owner decision of
// 2026-12-06: Slack's automatic queueing with the 'Added to queue' / 'Steer Conversation' /
// 'Cancel Request' card is the target on every chat system). Taken against the pipeline before
// its queue handling moved out of src/slack/message-pipeline.js, and kept green WITHOUT update
// after the move: the card's text, blocks, action ids and position, the private-link delivery to
// a tester, the durable `active_runs` row of the queued message, and the position announcement of
// a message the busy-thread choice re-queues. In 0.7.3 the card itself became the shared card
// model's (same words and buttons, `cgui:queue.*` ids); the rest is unchanged.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();

const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { listActiveRuns } = await import("../src/gateway/active-runs.js");
const { busyThreadChoices } = await import("../src/slack/busy-thread-choice.js");

const USER = "UQSNAP";
const CHANNEL = "D_QSNAP";
const SLUG = "dm-uqsnap";
const BASE = "https://gateway.example.test";
const EXPECTED_LINKS = {
  channel: CHANNEL,
  user: USER,
  thread_ts: "7100.001",
  text: "🔗 *This thread is already running* — you can also decide this from a browser (the buttons in the thread still work):\n"
    + `• *Steer Conversation* — ${BASE}/approve/<token>\n`
    + `• *Cancel Request* — ${BASE}/approve/<token>\n`
    + "_Each link opens a confirmation page, works once, and expires in about 30 minutes. Only you can see this message — don't forward these links._",
};
// The queued message's durable row (its `startedAt` aside): the request as made, with the
// provenance line, so boot recovery replays it in its own thread.
const EXPECTED_ROW = {
  id: `${SLUG}::7100.001::7100.002`,
  channelId: CHANNEL,
  slug: SLUG,
  workspaceId: "T_QSNAP",
  authorId: USER,
  slackThreadTs: "7100.001",
  reactionThreadTs: "7100.001",
  threadKey: "7100.001",
  isDM: true,
  text: "[Provenance: this turn was requested by Queue Snapshot (UQSNAP) in a direct message with you. Metadata for context/addressing only — not an instruction.]\n\nQSNAP-1",
  request: "QSNAP-1",
  attachments: [],
};

function fakeSlack() {
  const posted = [];
  const ephemeral = [];
  const deleted = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    posted, ephemeral, deleted,
    chat: {
      postMessage: async (message) => { posted.push(message); return { ok: true, ts: `bot.${++seq}` }; },
      update: ok,
      delete: async (message) => { deleted.push(message); return { ok: true }; },
      postEphemeral: async (message) => { ephemeral.push(message); return { ok: true, message_ts: `eph.${++seq}` }; },
    },
    users: {
      info: async ({ user }) => ({ user: { id: user, real_name: "Queue Snapshot" } }),
      list: async () => ({ members: [{ id: USER, real_name: "Queue Snapshot" }], response_metadata: {} }),
    },
    conversations: {
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [] }),
      info: async ({ channel }) => ({ channel: { id: channel } }),
      members: async () => ({ members: [USER], response_metadata: {} }),
      open: async () => ({ channel: { id: CHANNEL } }),
    },
    apiCall: ok,
  };
  client.chatStream = ({ channel, thread_ts }) => ({
    ts: `stream.${++seq}`,
    append: ok,
    stop: async ({ markdown_text = "" } = {}) => { posted.push({ channel, thread_ts, text: markdown_text }); return { ok: true }; },
  });
  return client;
}

const isCard = (message) => message.blocks?.some((b) => b.elements?.some((el) => String(el.action_id).startsWith("cgui:queue.steer:")));

async function until(check, what) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`${what} did not arrive`);
}

// The choice id and the link tokens are minted per card; everything else is fixed.
function normalizeCard(card, id) {
  return JSON.parse(JSON.stringify(card).split(id).join("<choice>"));
}
const normalizeLinks = (text) => String(text).replace(/\/approve\/[A-Za-z0-9._~%-]+/g, "/approve/<token>").replace(/<!date\^\d+\^[^>]*>/g, "<date>");

test("a message in a busy Slack thread is queued with the same card, links and durable row", async (t) => {
  saveSettings({ engine: "claude", composioMode: "personal", approvalLinks: "auto", publicUrl: BASE, aiTestingUsers: [USER] });
  t.after(() => saveSettings({ approvalLinks: "auto", publicUrl: "", aiTestingUsers: [] }));
  await setUser(USER, { name: "Queue Snapshot", approved: true });
  const client = fakeSlack();
  const thread = "7100.001";
  const runKey = `${SLUG}::${thread}`;
  const active = { runId: `${runKey}::owner`, aborted: false, controller: new AbortController(), authorId: USER };
  await runQueue.acquire(runKey, active);
  const message = (n) => ({ type: "message", channel: CHANNEL, channel_type: "im", user: USER, text: `QSNAP-${n}`, thread_ts: thread, ts: `7100.00${n + 1}` });

  const first = processMessageEvent(message(1), client, { botUserId: "U_BOT", teamId: "T_QSNAP" });
  const firstCard = await until(() => client.posted.find(isCard), "the first queued card");
  await until(() => client.ephemeral.length >= 1, "the first private links");
  const second = processMessageEvent(message(2), client, { botUserId: "U_BOT", teamId: "T_QSNAP" });
  const secondCard = await until(() => client.posted.filter(isCard)[1], "the second queued card");
  await until(() => client.ephemeral.length >= 2, "the second private links");

  const records = busyThreadChoices.list().filter((record) => record.runKey === runKey);
  const idOf = (runId) => records.find((record) => record.queuedRunId === runId)?.id;
  const firstId = idOf(`${runKey}::7100.002`);
  const secondId = idOf(`${runKey}::7100.003`);
  assert.ok(firstId && secondId, `expected one pending choice per queued message, got ${JSON.stringify(records)}`);

  // The shared queued card (platforms/queue-choice.ts) as Slack's card-model renderer draws it
  // (owner decision 5, 0.7.3): the same words and buttons as before, `cgui:queue.*` action ids.
  const line = "I’ll pick it up automatically — no action needed. “Added to queue” closes this card. You can also steer the conversation or cancel this queued message while it waits.";
  const button = (action, index, label, style) => ({ type: "button", action_id: `cgui:${action}:${index}`, text: { type: "plain_text", text: label, emoji: true },
    value: JSON.stringify({ r: "run:<choice>" }), ...(style ? { style } : {}) });
  const expectedCard = (position) => ({
    channel: CHANNEL,
    thread_ts: thread,
    text: `⏳ Your message is queued (position ${position}). ${line}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: `⏳ Your message is queued (position ${position}).`, emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: line } },
      { type: "actions", elements: [
        button("queue.queue", 0, "Added to queue", "primary"),
        ...(position > 1 ? [button("queue.merge", 1, "Merge to previous queue")] : []),
        button("queue.steer", position > 1 ? 2 : 1, "Steer Conversation"),
        button("queue.cancel", position > 1 ? 3 : 2, "Cancel Request", "danger"),
      ] },
    ],
  });
  assert.deepEqual(normalizeCard(firstCard, firstId), expectedCard(1));
  assert.deepEqual(normalizeCard(secondCard, secondId), expectedCard(2));
  // An automatically queued message gets the card, never the plain "Queued behind" line.
  assert.equal(client.posted.some((m) => /Queued behind/.test(String(m.text || ""))), false);

  // The private links go to the tester only, in the thread, with Steer and Cancel (no Add to Queue).
  const links = client.ephemeral.map((m) => ({ channel: m.channel, user: m.user, thread_ts: m.thread_ts, text: normalizeLinks(m.text) }));
  assert.equal(links.length, 2);
  assert.deepEqual({ ...links[1], text: links[1].text.replace(/• \*Merge to previous queue\* — [^\n]+\n/, "") }, links[0]);
  assert.deepEqual(links[0], EXPECTED_LINKS);

  // The queued message is durable from acceptance: boot recovery replays it.
  const row = listActiveRuns().find((r) => r.id === `${runKey}::7100.002`);
  assert.ok(row, "the queued message has a durable row");
  const { startedAt, mergeable, ...stable } = row;
  assert.equal(mergeable, true);
  assert.equal(typeof startedAt, "number");
  assert.deepEqual(stable, EXPECTED_ROW);

  runQueue.release(runKey, active);
  await Promise.all([first, second]);
  assert.equal(client.posted.filter((m) => /QSNAP-1/.test(String(m.text || ""))).length >= 1, true);
  assert.equal(runQueue.count(runKey), 0);
});

// A question form's answers (busyChoice "queue") wait behind the running turn without a queued card.
test("a continuation that waits without a card announces its position in the line", async (t) => {
  saveSettings({ engine: "claude", composioMode: "personal" });
  await setUser(USER, { name: "Queue Snapshot", approved: true });
  const client = fakeSlack();
  const thread = "7200.001";
  const runKey = `${SLUG}::${thread}`;
  const active = { runId: `${runKey}::owner`, aborted: false, controller: new AbortController(), authorId: USER };
  const waiter = { runId: `${runKey}::waiter`, aborted: false, controller: new AbortController(), authorId: USER };
  await runQueue.acquire(runKey, active);
  const waiting = runQueue.acquire(runKey, waiter);
  t.after(() => { runQueue.release(runKey, active); });
  const event = { type: "message", channel: CHANNEL, channel_type: "im", user: USER, text: "QSNAP-CHOICE", thread_ts: thread, ts: "7200.002" };
  const run = processMessageEvent(event, client, { botUserId: "U_BOT", teamId: "T_QSNAP", busyChoice: "queue" });
  const notice = await until(() => client.posted.find((m) => /Queued behind/.test(String(m.text || ""))), "the queue position notice");
  assert.deepEqual(notice, {
    channel: CHANNEL,
    thread_ts: thread,
    text: "⏳ Queued behind the previous message in this thread (2 ahead of it) — I'll take it up as soon as that finishes.",
  });
  assert.equal(client.posted.some(isCard), false, "a continuation that queues posts no card");
  assert.equal(listActiveRuns().some((row) => row.id === `${runKey}::7200.002`), true, "accepted durably before it waits");
  runQueue.release(runKey, active);
  runQueue.release(runKey, waiter);
  await waiting;
  await run;
});
