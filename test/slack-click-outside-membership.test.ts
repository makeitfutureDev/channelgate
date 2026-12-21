// A click on a card in a Slack conversation the app is no longer in (src/slack/ui-actions.ts).
// Slack refuses chat.update, chat.delete and chat.postEphemeral there (not_in_channel,
// channel_not_found) but still delivers a click on a message the app posted, with a response_url
// that answers for 30 minutes, membership or not. Every card's answer falls back to it, once, only
// after the first choice failed: the private reply as an ephemeral that replaces nothing, a settled
// repaint as replace_original, a removal as delete_original.
//
// And a click on a user-approval card that was retired for a newer one (its conversation was left,
// the person wrote elsewhere) rewrites that card to the replaced-card notice with nothing left to
// click, and tells the clicker the same sentence privately (QA case ONE-USER-09).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js");
const { applySlackCardResult, handleSlackUiAction } = await import("../src/slack/ui-actions.ts");
const { uiNotice } = await import("../src/platforms/ui-intent.ts");
const { requestApproval, replaceApprovalCard, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js");
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const {
  REPLACED_CARD_NOTICE, USER_APPROVAL_ACTION, executeUserApproval, setUserApprovalCardReplacer, setUserApprovalRequester, userApprovalAction,
} = await import("../src/gateway/user-approval-requests.ts");
const { setApprovalClient } = await import("../src/slack/approvals.js");

const CHANNEL = "C0LEFT0001", USER = "U0LEFTCLK", MESSAGE = "1766000000.000100", THREAD = "1765999999.000001";
const envelope = { channel: CHANNEL, userId: USER, messageTs: MESSAGE, threadTs: THREAD, ephemeral: false };
const quiet = () => {};
const slackError = (code: string) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { ok: false, error: code } });

// A Bolt client that records every call; `absent` refuses every call a non-member cannot make.
function fakeClient({ absent = "" }: { absent?: string } = {}) {
  const calls: { method: string; args: any }[] = [];
  const call = (method: string, refuses: boolean, answer: () => unknown = () => ({ ok: true })) => async (args: any) => {
    calls.push({ method, args });
    if (refuses && absent) throw slackError(absent);
    return answer();
  };
  let posted = 0;
  return {
    calls,
    of: (method: string) => calls.filter((entry) => entry.method === method).map((entry) => entry.args),
    chat: {
      update: call("chat.update", true),
      delete: call("chat.delete", true),
      postEphemeral: call("chat.postEphemeral", true),
      postMessage: call("chat.postMessage", Boolean(absent), () => ({ ok: true, ts: `2200.${++posted}` })),
    },
    views: { open: call("views.open", false), update: call("views.update", false) },
  };
}
function responder({ fails = false } = {}) {
  const sent: any[] = [];
  const respond = async (message: any) => { sent.push(message); if (fails) throw slackError("expired_url"); };
  return { sent, respond };
}
const hasButtons = (blocks: any[]) => blocks.some((block) => block.type === "actions");

for (const code of ["not_in_channel", "channel_not_found"]) {
  test(`a private answer Slack refuses (${code}) goes through the click's response_url once, ephemeral, replacing nothing`, async () => {
    const client = fakeClient({ absent: code });
    const { sent, respond } = responder();
    const logged: string[] = [];
    await applySlackCardResult(client, envelope, { final: false, text: "Still queued", reply: { text: "Still queued", privately: true } },
      { respond, log: (line: string) => logged.push(line) });
    assert.equal(client.of("chat.postEphemeral").length, 1, "the first choice is still chat.postEphemeral");
    assert.deepEqual(sent, [{ response_type: "ephemeral", replace_original: false, text: "Still queued" }]);
    assert.equal(client.of("chat.postMessage").length, 0, "answered: no visible thread fallback");
    assert.match(logged.join("\n"), new RegExp(`card answer \\(ephemeral\\) failed: ${code}`));
  });
}

test("a settled repaint Slack refuses goes through the response_url as replace_original, for everyone", async () => {
  const client = fakeClient({ absent: "not_in_channel" });
  const { sent, respond } = responder();
  await applySlackCardResult(client, envelope, { final: true, text: "Done", replace: uiNotice("Approval recorded", "Approved once.") }, { respond, log: quiet });
  assert.equal(client.of("chat.update").length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replace_original, true);
  assert.equal(sent[0].response_type, undefined, "a replacement for everyone, not an ephemeral one");
  assert.equal(sent[0].text, "Approved once.");
  assert.equal(hasButtons(sent[0].blocks), false);
  assert.equal(client.of("chat.postEphemeral").length, 0, "a settled card without a private line tells nobody else");
});

test("a removal Slack refuses goes through the response_url as delete_original", async () => {
  const client = fakeClient({ absent: "channel_not_found" });
  const { sent, respond } = responder();
  await applySlackCardResult(client, envelope, { final: true, remove: true, text: "Queued", replace: uiNotice("Queued", "Added to queue.") }, { respond, log: quiet });
  assert.equal(client.of("chat.delete").length, 1);
  assert.deepEqual(sent, [{ delete_original: true }]);
});

test("when the first choice works the response_url is never used", async () => {
  const client = fakeClient();
  const { sent, respond } = responder();
  await applySlackCardResult(client, envelope, { final: false, text: "Status", reply: { text: "Status", privately: true } }, { respond, log: quiet });
  await applySlackCardResult(client, envelope, { final: true, text: "Done", replace: uiNotice("Done", "Closed.") }, { respond, log: quiet });
  await applySlackCardResult(client, envelope, { final: true, remove: true, text: "Gone", replace: uiNotice("Gone", "Gone.") }, { respond, log: quiet });
  assert.deepEqual([client.of("chat.postEphemeral").length, client.of("chat.update").length, client.of("chat.delete").length], [1, 1, 1]);
  assert.deepEqual(sent, []);
});

test("without a response_url (or when it fails too) the answer is what it was: logged, and a non-refusal posted in the thread", async () => {
  const client = fakeClient({ absent: "not_in_channel" });
  const logged: string[] = [];
  await applySlackCardResult(client, envelope, { final: false, text: "Status", reply: { text: "Status", privately: true } }, { log: (line: string) => logged.push(line) });
  assert.match(logged.join("\n"), /card answer \(ephemeral\) failed: not_in_channel/);
  assert.deepEqual(client.of("chat.postMessage").map((args) => args.text), [`<@${USER}> Status`]);
  await applySlackCardResult(client, envelope, { final: true, text: "Done", replace: uiNotice("Done", "Closed.") }, { log: (line: string) => logged.push(line) });
  assert.match(logged.join("\n"), /card repaint failed: not_in_channel/);

  const { sent, respond } = responder({ fails: true });
  await applySlackCardResult(client, envelope, { final: false, text: "Status", reply: { text: "Status", privately: true } }, { respond, log: (line: string) => logged.push(line) });
  assert.equal(sent.length, 1, "tried once");
  assert.match(logged.join("\n"), /card answer \(ephemeral via response_url\) failed: expired_url/);
  assert.equal(client.of("chat.postMessage").length, 2, "then the thread fallback, as before");
});

test("an ephemeral card keeps its own path: no extra response_url answer when chat.postEphemeral fails in a thread", async () => {
  const client = fakeClient({ absent: "not_in_channel" });
  const { sent, respond } = responder();
  await applySlackCardResult(client, { ...envelope, ephemeral: true }, { final: false, text: "Status", reply: { text: "Status", privately: true } }, { respond, log: quiet });
  assert.deepEqual(sent, [{ delete_original: true }], "deleted through its response_url, then posted in the thread, as before");
});

// ── The retired user-approval card (ONE-USER-09) ───────────────────────────────────────────────

const ADMIN = "U0LEFTADM", NEW = "U0LEFTNEW";
setUserApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => (record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record) : { ok: false, error: "unexpected" }));
after(() => { setUserApprovalRequester(null); setUserApprovalCardReplacer(null); setDurableApprovalExecutor(null); setApprovalClient(null); });
await store.setUser(ADMIN, { approved: true, isAdmin: true });

async function conversation(id: string) {
  const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: id, access: "approved" });
  return { id, slug: entry.slug, meta: await store.getChannelMeta(entry.slug) };
}
// The card's Approve button, as a block_actions body an admin's click delivers.
function approveClick(post: any, channel: string, clicker = ADMIN) {
  const button = post.blocks.flatMap((block: any) => (block.type === "actions" ? block.elements : []))
    .find((element: any) => String(element.action_id).startsWith("cgui:approval.respond:"));
  assert.ok(button, "the posted card has an Approve button");
  return { type: "block_actions", user: { id: clicker }, channel: { id: channel }, trigger_id: "T0TRIGGER",
    container: { type: "message", channel_id: channel, message_ts: post.ts }, message: { ts: post.ts }, actions: [button] };
}

// The person writes in A (a card is posted there), the app leaves A, the person writes in B: the
// card in A is retired and a new one is posted in B. The repaint of A at retirement is refused,
// because the app is no longer there.
async function retiredCardScenario(tag: string) {
  const posting = fakeClient();
  setApprovalClient(posting);
  const absent = fakeClient({ absent: "not_in_channel" });
  setUserApprovalCardReplacer((record: any) => replaceApprovalCard(record, { client: absent }));
  const person = `${NEW}${tag}`;
  const a = await conversation(`C0LEFTA${tag}`), b = await conversation(`C0LEFTB${tag}`);
  const refuse = (where: typeof a) => requestAccessOnRefusal({ channelId: where.id, slug: where.slug, meta: where.meta, requesterId: person, requesterName: "Left New", threadKey: "1700.1" });
  assert.deepEqual(await refuse(a), { kind: "user", posted: true });
  const postA = { ...posting.of("chat.postMessage")[0], ts: "2200.1" };
  const first = findPendingApproval(approvalActionKey(userApprovalAction({ requesterId: person })));
  await store.patchChannelMeta(a.slug, { archived: true, archivedReason: "bot_removed", botMembership: "absent" });
  assert.deepEqual(await refuse(b), { kind: "user", posted: true });
  assert.match(getApprovalRequest(first.id).error, /^Retired:/);
  assert.equal(absent.of("chat.update").length, 1, "the repaint at retirement was tried, and refused");
  return { person, a, b, postA, postB: { ...posting.of("chat.postMessage")[1], ts: "2200.2" } };
}

test("a click on a retired card while the app is out of its conversation rewrites the card and tells the clicker, through the response_url", async () => {
  const { person, a, postA } = await retiredCardScenario("1");
  const absent = fakeClient({ absent: "not_in_channel" });
  const { sent, respond } = responder();
  await handleSlackUiAction({ ack: async () => {}, body: approveClick(postA, a.id), client: absent, respond }, { log: quiet });
  assert.equal(await store.getUser(person), null, "the retired card decides nothing");
  // First choice tried for each, then the response_url: the card for everyone, then the clicker.
  assert.equal(absent.of("chat.update").length, 1);
  assert.equal(absent.of("chat.postEphemeral").length, 1);
  assert.equal(sent.length, 2);
  const [replaced, told] = sent;
  assert.equal(replaced.replace_original, true);
  assert.equal(hasButtons(replaced.blocks), false, "nothing left to click");
  assert.match(JSON.stringify(replaced.blocks), /replaced by a newer card and decides nothing any more/);
  assert.deepEqual([told.response_type, told.replace_original], ["ephemeral", false]);
  assert.equal(told.text.includes("replaced by a newer card and decides nothing any more"), true);
  assert.match(REPLACED_CARD_NOTICE, /replaced by a newer card/);
});

test("with the app back in the conversation the same click rewrites the card with chat.update and answers with chat.postEphemeral", async () => {
  const { person, a, postA } = await retiredCardScenario("2");
  const present = fakeClient();
  const { sent, respond } = responder();
  await handleSlackUiAction({ ack: async () => {}, body: approveClick(postA, a.id), client: present, respond }, { log: quiet });
  assert.equal(await store.getUser(person), null);
  const [update] = present.of("chat.update");
  assert.deepEqual([update.channel, update.ts], [a.id, postA.ts]);
  assert.equal(hasButtons(update.blocks), false);
  assert.match(JSON.stringify(update.blocks), /replaced by a newer card/);
  const [ephemeral] = present.of("chat.postEphemeral");
  assert.deepEqual([ephemeral.channel, ephemeral.user], [a.id, ADMIN]);
  assert.match(ephemeral.text, /replaced by a newer card/);
  assert.deepEqual(sent, [], "the response_url is not used when Slack accepted both");
});

test("a click on the newer, pending card still decides it as before", async () => {
  const { person, b, postB } = await retiredCardScenario("3");
  const present = fakeClient();
  setApprovalClient(present);
  const { sent, respond } = responder();
  await handleSlackUiAction({ ack: async () => {}, body: approveClick(postB, b.id), client: present, respond }, { log: quiet });
  assert.equal((await store.getUser(person))?.approved, true);
  assert.equal(present.of("chat.postEphemeral").length, 0, "a decision repaints its own card; nothing private");
  assert.match(JSON.stringify(present.of("chat.update").at(-1)?.blocks), /now an approved ChannelGate user/);
  assert.deepEqual(sent, []);
});
