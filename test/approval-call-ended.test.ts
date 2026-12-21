// A volatile approval card (`request_approval`, a tool permission prompt) is answered through the
// tool call that waits on it. When that call ends without a decision — a new message steered the
// turn, a stop, the engine process died — the engine sees only its own error ("Connection
// closed") and nothing waits for the card any more. The gateway closes it at once
// (src/gateway/approvals.ts closeOrphanedApproval): the card is repainted as closed, a late click
// gets the same sentence, the event is audited, the call's answer says what happened, and the
// thread's next turn is told the card was posted and closed (approval-decision-notes.ts). Durable
// kinds hold no call open and are not touched. Proven on Microsoft Teams' card path (approval
// delivery → updateUi) and Slack's (the Block Kit renderer), and through the card action router.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { setUser, saveChannelMeta } = await import("../src/config/store.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { getDb } = await import("../src/db/index.js");
const {
  requestApproval, lookupApproval, handlePlatformApproval, CLOSED_CARD_NOTICE, CLOSED_CALL_REASON,
} = await import("../src/gateway/approvals.ts");
const { approvalDecisionNote } = await import("../src/gateway/approval-decision-notes.ts");
const { neutralCardActions } = await import("../src/gateway/card-action-handlers.ts");
const { createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
await import("../src/slack/approvals.js"); // registers the Block Kit card renderer
const { withTeamsUi } = await import("./fixtures/ui-connectors.ts");

const TEAMS = "teams:19:ended@thread.v2", TEAMS_SLUG = "teams-call-ended", AUTHOR = "29:ended-author";
const SLACK = "C_CALL_ENDED", SLACK_SLUG = "slack-call-ended", SLACK_AUTHOR = "U_CALL_ENDED";
await setUser(AUTHOR, { approved: true });
await setUser(SLACK_AUTHOR, { approved: true });
await saveChannelMeta(TEAMS_SLUG, { channelId: TEAMS, platform: "msteams", access: "approved", autoMode: false, adminMode: false });
await saveChannelMeta(SLACK_SLUG, { channelId: SLACK, platform: "slack", access: "approved", autoMode: false, adminMode: false });

const cards: any[] = [], updates: any[] = [];
const connector = withTeamsUi({ platform: "msteams", ready: () => true,
  postCard: async (payload: any) => { cards.push(payload); return { messageId: `m${cards.length}`, conversationId: TEAMS }; },
  updateCard: async (payload: any) => { updates.push(payload); },
  openDm: async () => "", post: async () => { throw new Error("No public bearer links"); },
});
registerTransport("msteams", { getConnector: () => connector });
after(() => unregisterTransport("msteams"));

const tick = () => new Promise((resolve) => setImmediate(resolve));
const closedRows = (id: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'approval_closed'").all() as { data: string }[])
  .map((row) => JSON.parse(row.data)).filter((data) => data.approvalId === id);

async function teamsCard(threadKey: string, extra: Record<string, unknown> = {}) {
  const ended = new AbortController();
  const pending = requestApproval(null, { channelId: TEAMS, slug: TEAMS_SLUG, authorId: AUTHOR, threadKey, toolName: "Plan: rename notes.txt",
    toolInput: { details: "Rename notes.txt to notes-old.txt" }, approvalType: "agent", ...extra }, { signal: ended.signal });
  await tick();
  const card = cards.at(-1);
  return { ended, pending, id: card.card.actions[0].data.r as string, messageId: `m${cards.length}` };
}

test("a request_approval call that ends without a decision closes its card on Teams, says why, and is audited", async () => {
  const { ended, pending, id, messageId } = await teamsCard("thread-steer");
  assert.ok(lookupApproval(id).entry, "the card is live while the call waits");
  const before = updates.length;
  ended.abort();
  const answer = await pending;
  assert.equal(answer.allow, false);
  assert.equal(answer.closed, true);
  assert.equal(answer.reason, CLOSED_CALL_REASON);
  assert.match(answer.reason, /card was posted in this thread and is now closed/);
  await tick();
  // The card is repainted as closed, with the one plain sentence.
  assert.equal(updates.length, before + 1);
  assert.equal(updates.at(-1).messageId, messageId);
  assert.ok(JSON.stringify(updates.at(-1).card).includes("conversation moved on before anyone decided"));
  assert.equal(updates.at(-1).text.endsWith(CLOSED_CARD_NOTICE), true);
  // Nothing is pending any more; the closed request is on record, never as pending.
  const { entry, record, resolved } = lookupApproval(id);
  assert.equal(entry, null);
  assert.equal(resolved, true);
  assert.equal(record?.status, "closed");
  // A late click gets the same sentence, and decides nothing.
  const late = await handlePlatformApproval({ id, conversationId: TEAMS, messageId, actorId: AUTHOR, decision: "deny" });
  assert.equal(late.ok, false);
  assert.equal(late.code, 409);
  assert.equal(late.error, CLOSED_CARD_NOTICE);
  // Audited once.
  const rows = closedRows(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "call_ended");
  assert.equal(rows[0].threadKey, "thread-steer");
  // The thread's next turn is told the card was posted and is closed — once.
  const note = approvalDecisionNote(TEAMS_SLUG, "thread-steer");
  assert.deepEqual(note.ids, [id]);
  assert.match(note.text, /was CLOSED without a decision/);
  assert.match(note.text, /The card WAS posted in this thread/);
  assert.match(note.text, /do not say the card may not have arrived/);
});

test("a late click routed through the card action router repaints the closed card with the sentence", async () => {
  const { ended, pending, id, messageId } = await teamsCard("thread-router");
  ended.abort();
  await pending;
  const respond = neutralCardActions().find((definition: any) => definition.name === "approval.respond")!;
  const result: any = await respond.handle({ ref: id, data: { decision: "deny" }, values: {}, conversationId: TEAMS, messageId, actorId: AUTHOR } as any);
  assert.equal(result.final, true);
  assert.equal(result.gone, true, "nothing decided it, so the chat system repaints the clicked card itself");
  assert.equal(result.text, CLOSED_CARD_NOTICE);
  assert.equal(result.reply.text, CLOSED_CARD_NOTICE);
  assert.ok(JSON.stringify(result.replace).includes(CLOSED_CARD_NOTICE));
});

test("a decision that arrives first is kept: a later end of the call closes nothing", async () => {
  const { ended, pending, id, messageId } = await teamsCard("thread-decided");
  const decided = await handlePlatformApproval({ id, conversationId: TEAMS, messageId, actorId: AUTHOR, decision: "deny" });
  assert.equal(decided.ok, true);
  ended.abort();
  const answer = await pending;
  assert.equal(answer.closed, undefined);
  assert.match(answer.reason, /^Denied by /);
  assert.equal(closedRows(id).length, 0);
  assert.equal(lookupApproval(id).record?.status, undefined, "a decided volatile card leaves no closed row");
});

test("a tool permission prompt is closed the same way, without a note to the model", async () => {
  const ended = new AbortController();
  const pending = requestApproval(null, { channelId: TEAMS, slug: TEAMS_SLUG, authorId: AUTHOR, threadKey: "thread-permission",
    toolName: "Bash", toolInput: { command: "ls" } }, { signal: ended.signal });
  await tick();
  const id = cards.at(-1).card.actions[0].data.r;
  ended.abort();
  assert.equal((await pending).closed, true);
  assert.equal(lookupApproval(id).record?.status, "closed");
  assert.equal(approvalDecisionNote(TEAMS_SLUG, "thread-permission").ids.length, 0);
});

test("a durable card holds no call open and is not closed when its call ends", async () => {
  const ended = new AbortController();
  const answer = await requestApproval(null, { channelId: TEAMS, slug: TEAMS_SLUG, authorId: AUTHOR, threadKey: "thread-durable",
    toolName: "Background job", toolInput: { details: "echo durable" }, approvalType: "agent",
    durableAction: { kind: "background_shell", channelId: TEAMS, slug: TEAMS_SLUG, authorId: AUTHOR, threadKey: "thread-durable", command: "echo durable-fixture" } },
  { signal: ended.signal });
  assert.equal(answer.pending, true);
  ended.abort();
  await tick();
  const { entry, record } = lookupApproval(answer.approvalId);
  assert.ok(entry, "the durable card is still decidable");
  assert.equal(record?.status, "pending");
  assert.equal(closedRows(String(answer.approvalId)).length, 0);
});

test("on Slack the closed card is repainted by the Block Kit renderer", async () => {
  const posted: any[] = [], repainted: any[] = [];
  const client = { chat: {
    postMessage: async (payload: any) => { posted.push(payload); return { ts: "1797277845.544529" }; },
    update: async (payload: any) => { repainted.push(payload); return { ok: true }; },
    postEphemeral: async () => ({ ok: true }),
  } };
  const ended = new AbortController();
  const pending = requestApproval({ getClient: () => client }, { channelId: SLACK, slug: SLACK_SLUG, authorId: SLACK_AUTHOR, threadKey: "1797277572.988979",
    toolName: "Plan: rename notes.txt", toolInput: { details: "Rename it" }, approvalType: "agent" }, { signal: ended.signal });
  await tick();
  assert.equal(posted.length, 1);
  ended.abort();
  assert.equal((await pending).closed, true);
  await tick();
  assert.equal(repainted.length, 1);
  assert.equal(repainted[0].ts, "1797277845.544529");
  assert.ok(JSON.stringify(repainted[0].blocks).includes("conversation moved on before anyone decided"));
  assert.ok(!JSON.stringify(repainted[0].blocks).includes("\"actions\""), "the closed card has no buttons");
});

test("the in-process daemon IPC hands the waiting call's signal to the approval handler", async () => {
  const seen: { signal: AbortSignal | null } = { signal: null };
  const daemon = createDirectDaemonIpc({ approval: (_body: unknown, options: { signal?: AbortSignal } = {}) => { seen.signal = options.signal || null; return { allow: false, reason: "x" }; } });
  const ended = new AbortController();
  await daemon.call("approval", {}, { signal: ended.signal });
  assert.equal(seen.signal, ended.signal);
});
