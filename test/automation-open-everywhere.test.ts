// ⏰ Automation everywhere: the two places an automation's post had no Automation control.
//
//   1. A Microsoft Teams or Google Chat reminder WITH an Acknowledge card: the real connectors
//      draw ⏰ Automation first in the card's own row (a click that opens a window or a card only
//      the clicker sees, so it never replaces the reminder), and Acknowledge keeps its exact data.
//   2. A typed `/automation` on every chat system (the button's typed twin, and the only control
//      on Google Chat over Pub/Sub, whose posts list `/automation <id>`): the same private link,
//      under the same rule, never posted into the shared thread.
//
// No engine is invoked; the links are minted by a recorded stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (path: string): Promise<any> => import(path);
const { platformOr } = await load("../src/platforms/registry.js");
const { createTeamsConnector } = await load("../src/platforms/msteams/connector.js");
const { createGoogleChatConnector } = await load("../src/platforms/googlechat/connector.js");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { renderUiCard: renderTeamsCard } = await load("../src/platforms/msteams/ui-render.ts");
const { renderUiCard: renderChatCard } = await load("../src/platforms/googlechat/ui-render.ts");
const { postNoticeWithAutomation, automationMenu } = await load("../src/platforms/deliver.ts");
const { privateReplyFor } = await load("../src/platforms/private-reply.ts");
const { rememberOwnPost } = await load("../src/platforms/own-posts.ts");
const { reminderAckUi, REMINDER_ACK_ACTION } = await load("../src/gateway/reminder-acks.ts");
const { replyMenuTypedLines } = await load("../src/gateway/reply-menu.ts");
const { dispatchPersonalCommand, AUTOMATION_COMMAND_TEXT_USAGE } = await load("../src/gateway/chat-home.ts");
const { PERSONAL_COMMAND, SHARED_PERSONAL_COMMAND } = await load("../src/gateway/personal-commands.ts");
const { CONTROL_COMMAND } = await load("../src/gateway/command-names.ts");
const { activityLaunch, automationOfThread, LAUNCH_AUTOMATION_DENIED, LAUNCH_AUTOMATION_GONE } = await load("../src/gateway/dashboard-launch.ts");
const { addSchedule, deleteSchedule } = await load("../src/config/schedules.js");
const { createScheduleRun, updateScheduleRun } = await load("../src/gateway/schedule-runs.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");

const GRANT = /https:\/\/gw\.example\.com\/activity\/open#/;
const ACK_ID = "a1b2c3d4";
const ack = () => reminderAckUi({ ackId: ACK_ID, heading: "⏰ Reminder", body: "File the report" });

// ── 1. the Acknowledge reminder carries ⏰ Automation ─────────────────────────────────────────

function teams() {
  const sent: any[] = [];
  const connector = createTeamsConnector({ capabilities: platformOr("msteams").capabilities, api: {
    listMembers: async () => [], sendActivity: async (_id: string, body: any) => { sent.push(body); return { messageId: `m${sent.length}` }; },
    updateActivity: async () => {},
  }, log: { warn() {} } });
  return { connector, sent };
}

function chat(buttons = true) {
  const sent: any[] = [];
  const api = { createMessage: async (_space: string, body: any) => { sent.push(body); return { messageId: `spaces/AAA/messages/m${sent.length}`, threadName: "spaces/AAA/threads/T9" }; },
    patchMessage: async () => {} };
  const connector = createGoogleChatConnector({ capabilities: { ...platformOr("googlechat").capabilities, buttons }, api, log: { warn() {} } });
  return { connector, sent };
}

test("Teams: a reminder's Acknowledge card leads its row with ⏰ Automation (a private window); Acknowledge is unchanged", async () => {
  const raw = `19:${randomUUID()}@thread.tacv2`;
  const { connector, sent } = teams();
  // Without an automation the card is exactly the feature's own card.
  await postNoticeWithAutomation(connector, { channel: `teams:${raw}`, text: "⏰ Reminder: File the report", ui: ack() });
  const plain = sent.at(-1).attachments[0].content;
  assert.deepEqual(plain, renderTeamsCard(ack()).card);
  await postNoticeWithAutomation(connector, { channel: `teams:${raw}`, text: "⏰ Reminder: File the report", ui: ack(), automationId: "sched42" });
  const card = sent.at(-1).attachments[0].content;
  assert.equal(sent.at(-1).attachments.length, 1, "one card, not a second message");
  assert.deepEqual(card.actions.map((item: any) => item.title), ["⏰ Automation", "Acknowledge"]);
  const [automation, acknowledge] = card.actions;
  assert.equal(automation.type, "Action.Submit");
  assert.deepEqual(automation.data.msteams, { type: "task/fetch" }, "it opens a window only the clicker sees");
  assert.deepEqual([automation.data.cgAction, automation.data.k, automation.data.c, automation.data.p, automation.data.u], ["menu.automation", "automation", raw, "sched42", ""]);
  assert.deepEqual(acknowledge, plain.actions[0], "Acknowledge keeps its exact data and form");
  assert.equal(acknowledge.verb, REMINDER_ACK_ACTION);
  assert.deepEqual({ ...card, actions: card.actions.slice(1) }, plain, "nothing else on the card changed");

  // The click: Teams' task/fetch for that button answers in a private window, with the link for the clicker.
  const launched: any[] = [], posted: any[] = [];
  const controls = createTeamsControls({ connector: { ...connector, post: async (m: any) => { posted.push(m); return {}; }, postCard: async (m: any) => { posted.push(m); return {}; } },
    log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); },
    launch: async (request: any) => { launched.push(request); return { ok: true, kind: request.kind, url: "https://gw.example.com/activity/open#k", text: "link" }; } });
  const answer: any = await controls.onInvoke({ type: "invoke", name: "task/fetch", id: "invoke-1", replyToId: "m2", from: { id: "29:clicker" },
    conversation: { id: `${raw};messageid=m2`, conversationType: "channel" }, channelData: { tenant: { id: "tenant-1" } },
    serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data: automation.data } });
  assert.equal(answer.body.task.type, "continue");
  const window = answer.body.task.value.card.content;
  assert.match(JSON.stringify(window), /Automation settings/);
  assert.match(window.actions[0].url, GRANT);
  assert.deepEqual([launched[0].kind, launched[0].userId, launched[0].conversationId, launched[0].automationId], ["automation", "29:clicker", `teams:${raw}`, "sched42"]);
  assert.deepEqual(posted, [], "nothing is posted into the conversation");
});

test("Google Chat: a reminder's Acknowledge card leads its button row with ⏰ Automation (a private card); Acknowledge is unchanged", async () => {
  const { connector, sent } = chat();
  await postNoticeWithAutomation(connector, { channel: "gchat:spaces/AAA", text: "⏰ Reminder: File the report", ui: ack() });
  const plain = sent.at(-1).cardsV2[0].card;
  await postNoticeWithAutomation(connector, { channel: "gchat:spaces/AAA", text: "⏰ Reminder: File the report", ui: ack(), automationId: "sched42" });
  const card = sent.at(-1).cardsV2[0].card;
  assert.equal(sent.at(-1).cardsV2.length, 1, "one card, not a second message");
  const rows = (c: any) => c.sections.flatMap((s: any) => s.widgets).filter((w: any) => w.buttonList);
  assert.equal(rows(card).length, rows(plain).length, "the same row");
  const [automation, acknowledge] = rows(card).at(-1).buttonList.buttons;
  assert.equal(automation.text, "⏰ Automation");
  assert.equal(automation.onClick.action.function, "menu.automation");
  assert.deepEqual(acknowledge, rows(plain).at(-1).buttonList.buttons[0], "Acknowledge keeps its exact data");
  assert.deepEqual(renderChatCard(ack(), { capabilities: { buttons: true } }).sections.length, plain.sections.length);

  // The click: a card only the clicker sees, never an edit of the reminder.
  const entry = await upsertChannelEntry("gchat:spaces/AAA", { name: "Team space", type: "channel", platform: "googlechat" });
  await saveChannelMeta(entry.slug, { access: "approved" });
  const launched: any[] = [], posts: any[] = [];
  const controls = createGoogleChatControls({ connector: { platform: "googlechat", botUserId: "users/bot", capabilities: { buttons: true, modals: false },
    post: async () => assert.fail("nothing is posted into the conversation"), postCard: async (payload: any) => { posts.push(payload); return { messageId: "spaces/AAA/messages/p" }; },
    updateCard: async () => assert.fail("the reminder is not replaced") }, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); },
  launch: async (request: any) => { launched.push(request); return { ok: true, kind: request.kind, url: "https://gw.example.com/activity/open#k", text: "link" }; } });
  await controls.onCard({ conversationId: "gchat:spaces/AAA", rawConversationId: "spaces/AAA", userId: "bob@example.com", threadKey: "spaces/AAA/threads/T9",
    raw: { senderName: "users/5678" }, messageId: "spaces/AAA/messages/m2", action: automation.onClick.action, formInputs: {} });
  assert.deepEqual([launched[0].kind, launched[0].automationId, launched[0].userId], ["automation", "sched42", "bob@example.com"]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].privateTo, "users/5678", "a card only the clicker can see");
  assert.match(JSON.stringify(posts[0].card), GRANT);
});

test("Google Chat over Pub/Sub: a reminder lists the typed `/automation <id>`; Slack-only Block Kit paths are untouched", async () => {
  const { connector, sent } = chat(false);
  await postNoticeWithAutomation(connector, { channel: "gchat:spaces/AAA", text: "⏰ Reminder: stretch", automationId: "sched42" });
  assert.match(JSON.stringify(sent.at(-1).cardsV2), /Automation: \/automation sched42/);
  assert.doesNotMatch(JSON.stringify(sent.at(-1).cardsV2), /menu\.automation/, "no button where clicks never arrive");
  assert.deepEqual(replyMenuTypedLines({ conversationId: "spaces/AAA", automationId: "sched42", automationOnly: true }), ["Automation: /automation sched42"]);
  assert.equal(automationMenu({ replyMenu: false }, { channel: "gchat:spaces/AAA", automationId: "sched42", alone: true }), null);
});

// ── 2. the typed `/automation` on every chat system ──────────────────────────────────────────

const minted: any[] = [];
const launch = (request: any) => activityLaunch(request, { grantUrl: async (args: any) => { minted.push(args); return "https://gw.example.com/activity/open#abc"; } });

function surfaces() {
  const shared: string[] = [], privately: any[] = [];
  const record = (platform: string) => ({
    platform, capabilities: platformOr(platform).capabilities, replyMenu: true,
    openDm: async (userId: string) => `dm-${userId}`,
    post: async (payload: any) => { privately.push({ platform, ...payload }); return { messageId: `p${privately.length}`, conversationId: payload.conversationId, ...(payload.ephemeralTo ? { ephemeral: true } : {}) }; },
  });
  return { shared, privately, record, reply: async (text: string) => { shared.push(text); } };
}

const CASES = [
  { platform: "slack", channel: "C0AUTO1", raw: "C0AUTO1", thread: "1700000000.000100", user: "U_AUTO" },
  { platform: "msteams", channel: "teams:19:auto@thread.tacv2", raw: "19:auto@thread.tacv2", thread: "1700000000000", user: "29:auto" },
  { platform: "googlechat", channel: "gchat:spaces/AUTO", raw: "spaces/AUTO", thread: "spaces/AUTO/threads/T1", user: "auto@example.com" },
];

for (const c of CASES) {
  test(`${c.platform}: /automation in an automation's thread privately returns its link; refusals are private too`, async () => {
    await setUser(c.user, { approved: true, isAdmin: false, name: "Auto Member", platform: c.platform });
    await setUser(`${c.user}-admin`, { approved: true, isAdmin: true, name: "Auto Admin", platform: c.platform });
    const task = addSchedule({ kind: "task", channelId: c.channel, slug: `auto-${c.platform}`, cron: "0 9 * * *", prompt: "report", createdBy: c.user, notify: "none" });
    const run = createScheduleRun(task);
    updateScheduleRun(run.id, { thread: c.thread });
    const s = surfaces();
    const connector = s.record(c.platform);
    const ask = (text: string, actor = c.user, extra: Record<string, unknown> = {}) => dispatchPersonalCommand({ platform: c.platform, actor, text, connector,
      privately: privateReplyFor(connector, { platform: c.platform, isDM: false, conversationId: c.channel, rawConversationId: c.raw, threadKey: c.thread, userId: actor }),
      conversationId: c.channel, threadKey: c.thread, ...extra }, s.reply, { launch, threadAutomation: (request: any) => automationOfThread(request),
      directMessage: async () => assert.fail("a private path exists here") } as any);

    assert.equal(await ask("/automation"), true);
    const answer = s.privately.at(-1);
    assert.match(answer.text, /Open automation settings/);
    assert.match(answer.text, GRANT);
    assert.equal(minted.at(-1).userId, c.user);
    assert.match(minted.at(-1).next, new RegExp(`automation=${encodeURIComponent(c.channel).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}%2F${task.id}&tab=settings`));
    // Where it landed: Slack ephemeral, Google Chat a private message in place, Teams the person's DM.
    if (c.platform === "msteams") assert.equal(answer.conversationId, `dm-${c.user}`);
    else assert.equal(answer.ephemeralTo, c.user);
    for (const line of s.shared) assert.doesNotMatch(line, GRANT, "the shared thread never hears the link");

    // The id the post lists works anywhere in the conversation; text that is not an id is the usage.
    await ask(`/automation ${task.id}`, c.user, { threadKey: "", nativeThreadKey: "" });
    assert.match(s.privately.at(-1).text, GRANT);
    await ask("/automation open it please");
    // As each chat system shows it: Markdown escapes dropped, Slack's entities decoded (mrkdwn
    // escapes code too, because it parses control sequences between backticks).
    const shown = (text: string) => text.replace(/\\/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    assert.equal(shown(s.privately.at(-1).text), shown(AUTOMATION_COMMAND_TEXT_USAGE));
    await ask("/automation", c.user, { threadKey: "elsewhere" });
    assert.match(s.privately.at(-1).text, /Send `?\/automation`? in the thread/);

    // A /sudo automation: members are refused, administrators get the link.
    const sudo = addSchedule({ kind: "task", channelId: c.channel, slug: `auto-${c.platform}`, cron: "0 9 * * *", prompt: "host work", createdBy: `${c.user}-admin`, notify: "none", sudo: true });
    await ask(`/automation ${sudo.id}`);
    assert.equal(s.privately.at(-1).text, LAUNCH_AUTOMATION_DENIED);
    await ask(`/automation ${sudo.id}`, `${c.user}-admin`);
    assert.match(s.privately.at(-1).text, GRANT);
    // Another conversation's automation is not this one's; a deleted one no longer exists.
    const elsewhere = addSchedule({ kind: "task", channelId: `${c.channel}x`, slug: "auto-elsewhere", cron: "0 9 * * *", prompt: "x", createdBy: c.user, notify: "none" });
    await ask(`/automation ${elsewhere.id}`);
    assert.equal(s.privately.at(-1).text, LAUNCH_AUTOMATION_GONE);
    deleteSchedule(task.id);
    await ask("/automation");
    assert.equal(s.privately.at(-1).text, LAUNCH_AUTOMATION_GONE);
    for (const line of s.shared) assert.doesNotMatch(line, GRANT);
    deleteSchedule(sudo.id); deleteSchedule(elsewhere.id);
  });
}

test("a surface with no private answer in place sends /automation to the person's direct message, never the shared thread", async () => {
  await setUser("dm-only@example.com", { approved: true, name: "DM Only", platform: "googlechat" });
  const task = addSchedule({ kind: "task", channelId: "gchat:spaces/DMO", slug: "auto-dmo", cron: "0 9 * * *", prompt: "r", createdBy: "dm-only@example.com", notify: "none" });
  const shared: string[] = [], dms: any[] = [];
  for (const privately of [null, { where: "none", send: async () => assert.fail("no private path") }]) {
    await dispatchPersonalCommand({ platform: "googlechat", actor: "dm-only@example.com", text: `/automation ${task.id}`, connector: { platform: "googlechat" }, privately,
      conversationId: "gchat:spaces/DMO", threadKey: "" }, async (text: string) => { shared.push(text); },
    { launch, threadAutomation: async () => "", directMessage: async (_connector: unknown, userId: string, text: string) => { dms.push({ userId, text }); return { messageId: "d1", conversationId: "spaces/DM" }; } } as any);
  }
  assert.equal(dms.length, 2);
  assert.equal(dms[0].userId, "dm-only@example.com");
  assert.match(dms[0].text, GRANT);
  assert.deepEqual(shared, ["📬 I sent your `/automation` answer to our personal chat.", "📬 I sent your `/automation` answer to our personal chat."]);
  // A direct message that cannot be delivered says so, still without the link.
  const lost: string[] = [];
  await dispatchPersonalCommand({ platform: "googlechat", actor: "dm-only@example.com", text: `/automation ${task.id}`, connector: { platform: "googlechat" }, privately: null,
    conversationId: "gchat:spaces/DMO" }, async (text: string) => { lost.push(text); }, { launch, threadAutomation: async () => "", directMessage: async () => null } as any);
  assert.match(lost[0], /couldn’t reach you privately/);
  assert.doesNotMatch(lost.join("\n"), GRANT);
  deleteSchedule(task.id);
});

test("the thread an /automation is typed in names its automation: the fire's session, a run's thread, the bot's own post", async () => {
  const channelId = "gchat:spaces/LOOK";
  const task = addSchedule({ kind: "task", channelId, slug: "auto-look", cron: "0 9 * * *", prompt: "r", createdBy: "x", notify: "none" });
  const reminder = addSchedule({ kind: "reminder", channelId, slug: "auto-look", cron: "0 9 * * *", prompt: "stretch", createdBy: "x", notify: "none" });
  // A scheduled fire's own session key.
  assert.equal(await automationOfThread({ conversationId: channelId, keys: [`sched-${task.id}-1765000000000`] }), task.id);
  // A run posted in that thread.
  updateScheduleRun(createScheduleRun(task).id, { thread: "spaces/LOOK/threads/R1" });
  assert.equal(await automationOfThread({ conversationId: channelId, keys: ["spaces/LOOK/threads/R1"] }), task.id);
  // A reminder over Google Chat records its MESSAGE; a reply names the thread that message started.
  updateScheduleRun(createScheduleRun(reminder).id, { thread: "spaces/LOOK/messages/M1" });
  rememberOwnPost({ conversationId: channelId, messageId: "spaces/LOOK/messages/M1", threadKey: "spaces/LOOK/threads/M1T", root: true, kind: "reminder" });
  assert.equal(await automationOfThread({ conversationId: channelId, keys: ["spaces/LOOK/threads/M1T", "spaces/LOOK/threads/M1T"] }), reminder.id);
  // A quoted post (a flat chat) is a key of its own.
  assert.equal(await automationOfThread({ conversationId: channelId, keys: ["group:x", "", "spaces/LOOK/messages/M1"] }), reminder.id);
  // An automation that keeps the thread as its own (a delivery thread), when exactly one does.
  const delivering = addSchedule({ kind: "task", channelId, slug: "auto-look", cron: "0 9 * * *", prompt: "r", createdBy: "x", notify: "none", delivery: "thread", deliveryThread: "spaces/LOOK/threads/D1" });
  assert.equal(await automationOfThread({ conversationId: channelId, keys: ["spaces/LOOK/threads/D1"] }), delivering.id);
  // Nothing in another conversation, and nothing for an unknown thread.
  assert.equal(await automationOfThread({ conversationId: "gchat:spaces/OTHER", keys: ["spaces/LOOK/threads/R1"] }), "");
  assert.equal(await automationOfThread({ conversationId: channelId, keys: ["spaces/LOOK/threads/none"] }), "");
  for (const row of [task, reminder, delivering]) deleteSchedule(row.id);
});

test("/automation is a personal control command on every chat system's typed path", () => {
  for (const text of ["/automation", "/automation abc123", "/AUTOMATION", "/automation  "]) {
    assert.ok(PERSONAL_COMMAND.test(text), text);
    assert.ok(SHARED_PERSONAL_COMMAND.test(text), text);
    assert.ok(CONTROL_COMMAND.test(text), text);
  }
  for (const text of ["/automations", "automation", "/autom"]) assert.equal(PERSONAL_COMMAND.test(text), false, text);
});
