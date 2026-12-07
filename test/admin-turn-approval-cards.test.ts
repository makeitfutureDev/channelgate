// Approval cards in an Admin-mode conversation on Microsoft Teams, Google Chat and Slack.
//
// An organization admin's own live turn there runs with the permission bypass like on Slack
// (gateway/run.js mayEscalate; test/admin-turn-spawn-flags.test.ts), so it raises no permission
// prompt. The admin's runs that may not escalate (a restart replay, a background agent, a
// schedule) run at the admin tier (gateway/run.js adminUnattendedTier): a permission prompt one
// raises is answered by the daemon without a card. Everyone else in the same conversation keeps
// the card path (platforms/approval-delivery.js; on Slack the card the core defines, drawn by
// src/slack/approvals.js and clicked through the card action router), and a card decides once.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { setUser, saveChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { requestApproval, lookupApproval, handlePlatformApproval } = await import("../src/gateway/approvals.ts");
const { approvalPostureFor } = await import("../src/gateway/approval-posture.ts");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");
const { normalizeCardEvent, parseChatEvent } = await load("../src/platforms/googlechat/events.js");

type Payload = Record<string, any>;
type Answer = { allow?: boolean; reason?: string; pending?: boolean };
const tick = () => new Promise((resolve) => setImmediate(resolve));
// The posture each run resolves (run-stages/posture.ts): the admin tier turns Auto on for the
// admin author; a member's run keeps the channel's Admin mode with Auto off.
const ADMIN_TIER = approvalPostureFor({ adminMode: true, autoMode: true, allowBash: true });
const MEMBER_RUN = approvalPostureFor({ adminMode: true, autoMode: false, allowBash: true });

// ── Microsoft Teams ─────────────────────────────────────────────────────────────────────────────
const TEAMS = "teams:19:admin-turn-cards@thread.tacv2", TEAMS_SLUG = "admin-turn-cards-teams";
const TEAMS_ADMIN = "29:atc-card-admin", TEAMS_MEMBER = "29:atc-card-member", TEAMS_OTHER = "29:atc-card-other";
await setUser(TEAMS_ADMIN, { approved: true, isAdmin: true, platform: "msteams" });
await setUser(TEAMS_MEMBER, { approved: true, platform: "msteams" });
await setUser(TEAMS_OTHER, { approved: true, platform: "msteams" });
await saveChannelMeta(TEAMS_SLUG, { channelId: TEAMS, platform: "msteams", access: "approved", adminMode: true, autoMode: false, allowBash: true });
const teamsCards: Payload[] = [], teamsUpdates: Payload[] = [];
const teams = withTeamsUi({ platform: "msteams", ready: () => true,
  postCard: async (payload: Payload) => { teamsCards.push(payload); return { messageId: `t${teamsCards.length}`, conversationId: TEAMS }; },
  updateCard: async (payload: Payload) => { teamsUpdates.push(payload); },
  openDm: async () => "", post: async () => { throw new Error("no fallback post expected"); },
});

// ── Google Chat ─────────────────────────────────────────────────────────────────────────────────
const CHAT = "gchat:spaces/ATCCARDS", CHAT_SLUG = "admin-turn-cards-chat", CHAT_THREAD = "spaces/ATCCARDS/threads/t1";
const CHAT_ADMIN = "atc-card-admin@example.com", CHAT_MEMBER = "atc-card-member@example.com";
await setUser(CHAT_ADMIN, { approved: true, isAdmin: true, platform: "googlechat" });
await setUser(CHAT_MEMBER, { approved: true, platform: "googlechat" });
await saveChannelMeta(CHAT_SLUG, { channelId: CHAT, platform: "googlechat", access: "approved", adminMode: true, autoMode: false, allowBash: true });
const chatCards: Payload[] = [], chatRepaints: Payload[] = [];
const CHAT_MESSAGE = "spaces/ATCCARDS/messages/card";
const google = withChatUi({ platform: "googlechat", ready: () => true,
  postCard: async (payload: Payload) => { chatCards.push(payload); return { messageId: CHAT_MESSAGE, conversationId: CHAT }; },
  updateCard: async (payload: Payload) => { chatRepaints.push(payload); },
  post: async () => assert.fail("a native approval never posts a fallback"),
  openDm: async () => assert.fail("a native approval never opens another conversation"),
}, { buttons: true, modals: true });

registerTransport("msteams", { getConnector: () => teams });
registerTransport("googlechat", { getConnector: () => google });
const controls = createGoogleChatControls({ connector: google, log: { warn() {} } });
after(() => { controls.stop(); unregisterTransport("msteams"); unregisterTransport("googlechat"); });

const ask = (channelId: string, slug: string, authorId: string, threadKey: string, runPosture: unknown, toolName = "Bash") =>
  requestApproval(null, { channelId, slug, authorId, threadKey, toolName, toolInput: { command: "touch fixture.txt" }, approvalType: "permission", runPosture }) as Promise<Answer>;

test("Teams and Google Chat: an admin-tier prompt of the admin in an Admin-mode conversation is answered without a card", async () => {
  for (const [channelId, slug, authorId, threadKey, cards] of [
    [TEAMS, TEAMS_SLUG, TEAMS_ADMIN, "group:admin", teamsCards],
    [CHAT, CHAT_SLUG, CHAT_ADMIN, CHAT_THREAD, chatCards],
  ] as const) {
    const before = cards.length;
    const answer = await ask(channelId, slug, authorId, threadKey, ADMIN_TIER);
    assert.equal(answer.allow, true, channelId);
    assert.match(String(answer.reason), /auto-approved/);
    assert.equal(cards.length, before, `${channelId}: no card`);
  }
});

test("a demoted admin's next prompt gets a card again: the rank is read when the prompt arrives", async (t) => {
  t.after(() => setUser(TEAMS_ADMIN, { isAdmin: true }));
  await setUser(TEAMS_ADMIN, { isAdmin: false });
  const before = teamsCards.length;
  const pending = ask(TEAMS, TEAMS_SLUG, TEAMS_ADMIN, "group:demoted", ADMIN_TIER);
  await tick();
  assert.equal(teamsCards.length, before + 1, "a card is posted");
  const id = teamsCards.at(-1)!.card.actions[0].data.r;
  assert.equal((await handlePlatformApproval({ id, conversationId: TEAMS, messageId: `t${teamsCards.length}`, actorId: TEAMS_ADMIN, decision: "deny" })).ok, true);
  assert.equal((await pending).allow, false);
});

test("Teams: a member in the same Admin-mode conversation gets a card, and it decides once", async () => {
  const before = teamsCards.length;
  const pending = ask(TEAMS, TEAMS_SLUG, TEAMS_MEMBER, "group:member", MEMBER_RUN);
  await tick();
  assert.equal(teamsCards.length, before + 1, "the member's prompt posts a card");
  assert.equal(teamsCards.at(-1)!.conversationId, TEAMS);
  const id = teamsCards.at(-1)!.card.actions[0].data.r;
  // The "Approve once" button's own data: its scope, no decision word (gateway/approval-card.ts).
  assert.deepEqual(teamsCards.at(-1)!.card.actions[0].data, { cgAction: "approval.respond", r: id, scope: "once" });
  const click = { id, conversationId: TEAMS, messageId: `t${teamsCards.length}`, actorId: TEAMS_MEMBER, scope: "once" };
  // Someone who may not decide it, and a forged message, change nothing.
  for (const invalid of [{ actorId: "29:atc-stranger" }, { messageId: "forged" }, { conversationId: "teams:19:other@thread.tacv2" }]) {
    assert.equal((await handlePlatformApproval({ ...click, ...invalid })).ok, false, JSON.stringify(invalid));
    assert.ok(lookupApproval(id).entry, "still pending");
  }
  const [first, second] = await Promise.all([handlePlatformApproval(click), handlePlatformApproval(click)]);
  assert.deepEqual([first.ok, second.ok].sort(), [false, true], "one decision wins");
  assert.equal((await pending).allow, true);
  assert.equal((await handlePlatformApproval(click)).code, 409, "a later click is refused");
});

test("Teams: the member's run cannot borrow the admin rule by claiming the admin tier", async () => {
  // The daemon answers only for the AUTHOR the request names; a member's prompt with an Auto
  // posture is answered by Auto, which the member's run never carries in an Admin-mode
  // conversation without Auto (approval-posture.ts intersects it with the stored channel).
  const before = teamsCards.length;
  const pending = ask(TEAMS, TEAMS_SLUG, TEAMS_MEMBER, "group:member-claims", ADMIN_TIER);
  await tick();
  assert.equal(teamsCards.length, before + 1, "still a card");
  const id = teamsCards.at(-1)!.card.actions[0].data.r;
  assert.equal((await handlePlatformApproval({ id, conversationId: TEAMS, messageId: `t${teamsCards.length}`, actorId: TEAMS_MEMBER, decision: "deny" })).ok, true);
  assert.equal((await pending).allow, false);
});

test("Google Chat: a member in the same Admin-mode conversation gets a card, and it decides once", async () => {
  const before = chatCards.length;
  const pending = ask(CHAT, CHAT_SLUG, CHAT_MEMBER, CHAT_THREAD, MEMBER_RUN);
  await tick();
  assert.equal(chatCards.length, before + 1, "the member's prompt posts a card");
  const button = (label: string) => chatCards.at(-1)!.card.sections.flatMap((section: Payload) => section.widgets)
    .flatMap((widget: Payload) => widget.buttonList?.buttons || []).find((item: Payload) => item.text === label);
  const parameters = Object.fromEntries(button("Approve once").onClick.action.parameters.map(({ key, value }: Payload) => [key, value]));
  const id = JSON.parse(parameters.r);
  const click = (user: Payload) => controls.onCard(normalizeCardEvent(parseChatEvent({ chat: { user, buttonClickedPayload: {
    space: { name: "spaces/ATCCARDS", spaceType: "SPACE", displayName: "Admin turn cards" },
    message: { name: CHAT_MESSAGE, thread: { name: CHAT_THREAD }, sender: { type: "BOT", name: "users/bot" } },
  } }, commonEventObject: { parameters } })));
  await click({ email: "atc-stranger@example.com", name: "users/stranger" });
  assert.ok(lookupApproval(id).entry, "a stranger's click decides nothing");
  await click({ email: CHAT_MEMBER, name: "users/member" });
  assert.equal((await pending).allow, true);
  const painted = chatRepaints.length;
  assert.ok(painted >= 1, "the card shows the decision");
  await click({ email: CHAT_MEMBER, name: "users/member" });
  assert.match(JSON.stringify(chatCards.at(-1)!.card), /expired or already handled/, "a second click is refused");
  assert.equal(chatRepaints.length, painted, "and changes nothing");
});

// ── Slack ───────────────────────────────────────────────────────────────────────────────────────
const { handleSlackUiAction } = await import("../src/slack/ui-actions.ts");
const { setApprovalClient } = await load("../src/slack/approvals.js");
const SLACK = "C0ATCCARDS", SLACK_SLUG = "admin-turn-cards-slack", SLACK_ADMIN = "U0ATCADMIN", SLACK_MEMBER = "U0ATCMEMBER";
await setUser(SLACK_ADMIN, { approved: true, isAdmin: true });
await setUser(SLACK_MEMBER, { approved: true });
await saveChannelMeta(SLACK_SLUG, { channelId: SLACK, access: "approved", adminMode: true, autoMode: false, allowBash: true });
const slackCards: Payload[] = [], slackUpdates: Payload[] = [], slackWhispers: Payload[] = [];
setApprovalClient({ chat: {
  postMessage: async (payload: Payload) => { slackCards.push(payload); return { ok: true, ts: `1766000000.00000${slackCards.length}` }; },
  update: async (payload: Payload) => { slackUpdates.push(payload); return { ok: true }; },
  postEphemeral: async (payload: Payload) => { slackWhispers.push(payload); return { ok: true }; },
} });

test("Slack: the admin's admin-tier prompt needs no card; a member's card decides once through the router", async () => {
  const before = slackCards.length;
  const own = await ask(SLACK, SLACK_SLUG, SLACK_ADMIN, "1766.1", ADMIN_TIER);
  assert.equal(own.allow, true);
  assert.equal(slackCards.length, before, "no card for the admin's own run");

  const pending = ask(SLACK, SLACK_SLUG, SLACK_MEMBER, "1766.2", MEMBER_RUN);
  await tick();
  assert.equal(slackCards.length, before + 1, "the member's prompt posts a card");
  const ts = `1766000000.00000${slackCards.length}`;
  const once = slackCards.at(-1)!.blocks.find((block: Payload) => block.type === "actions").elements[0];
  assert.equal(once.action_id, "cgui:approval.respond:0");
  const click = (user: string) => handleSlackUiAction({ ack: async () => {}, client: { chat: { update: async (payload: Payload) => { slackUpdates.push(payload); }, postEphemeral: async (payload: Payload) => { slackWhispers.push(payload); }, postMessage: async () => ({}) }, views: { open: async () => ({}), update: async () => ({}) } },
    body: { type: "block_actions", user: { id: user }, channel: { id: SLACK }, container: { type: "message", channel_id: SLACK, message_ts: ts }, actions: [{ action_id: once.action_id, value: once.value }] } });
  await click("U0ATCSTRANGER");
  assert.ok(lookupApproval(JSON.parse(once.value).r).entry, "a stranger's click decides nothing");
  assert.equal(slackWhispers.at(-1)!.text, "You're not allowed to approve actions for this run.");
  await Promise.all([click(SLACK_MEMBER), click(SLACK_MEMBER)]);
  assert.equal((await pending).allow, true);
  assert.equal(slackUpdates.filter((payload) => payload.text === "Resolved").length, 1, "one decision wins");
});
