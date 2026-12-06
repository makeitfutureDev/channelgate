// A notice's card defined once (src/platforms/ui-intent.ts) and posted through postNotice({ ui }):
// each connector's renderUi produces its chat system's format, a connection that shows no card gets
// the card's text rung, a private notice is never a shared card, the redactor covers the card and
// what was rendered from it, and updateNoticeUi repaints a posted card through the connector's
// updateUi. The reminder and background-work cards ride the same path on every chat system.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { postNotice, postDirectMessage, updateNoticeUi } = await import("../src/platforms/notify.js");
const { uiActionButton, uiCard, uiLinkButton } = await import("../src/platforms/ui-intent.ts");
const { createSlackConnector, slackAdapter } = await import("../src/platforms/slack.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { renderUiCard: renderTeamsCard } = await import("../src/platforms/msteams/ui-render.ts");
const { renderUiCard: renderChatCard } = await import("../src/platforms/googlechat/ui-render.ts");
const { reminderAckButtons, reminderAckUi, closeReminderCards } = await import("../src/gateway/reminder-acks.ts");
const { backgroundStartedUi, backgroundStatusUi } = await import("../src/gateway/background-status.js");
const { mintPlaceholder } = await import("../src/gateway/egress/placeholders.js");

const card = () => uiCard({ ref: "abc123", title: "Deploy finished", text: "Deploy finished: all green",
  body: [{ kind: "text", md: "All **green**." }, { kind: "person", userId: "29:ada" }],
  actions: [uiActionButton({ action: "bgjob.status", label: "Check status" }), uiLinkButton({ label: "Open", url: "https://example.com/run/1" })] });

function surface(renderUi?: (ui: any, options: any) => any) {
  const posts: any[] = [], cards: any[] = [], updates: any[] = [];
  return { posts, cards, updates, connector: {
    platform: "x", capabilities: {}, openDm: async (userId: string) => `dm-${userId}`,
    ...(renderUi ? { renderUi } : {}),
    async post(payload: any) { posts.push(payload); return { messageId: `p${posts.length}` }; },
    async postCard(payload: any) { cards.push(payload); return { messageId: `c${cards.length}` }; },
    async updateUi(payload: any) { updates.push(payload); },
  } };
}

test("a card the connector renders is posted as that chat system's card, with the caller's line beside it", async () => {
  const seen: any[] = [];
  const s = surface((ui, options) => { seen.push(options.personName("29:ada")); return { card: renderTeamsCard(ui, options).card }; });
  const mentions = [{ type: "mention", text: "<at>Ada</at>", mentioned: { id: "29:ada", name: "Ada" } }];
  const posted = await postNotice(s.connector, { conversationId: "c", threadKey: "t", text: "deploy done", ui: card(), mentions });
  assert.deepEqual(posted, { messageId: "c1" });
  assert.equal(s.posts.length, 0);
  assert.deepEqual(s.cards[0], { conversationId: "c", threadKey: "t", card: renderTeamsCard(card(), { personName: () => "Ada" }).card, text: "deploy done" });
  assert.deepEqual(seen, ["Ada"], "the renderer is told the names the mention entities carry");
  await postNotice(s.connector, { conversationId: "c", ui: card() });
  assert.equal(s.cards[1].text, "Deploy finished: all green", "without a line of its own the card's fallback text is used");
});

test("blocks a renderer returns ride an ordinary post; the legacy native payloads give way to the card", async () => {
  const s = surface(() => ({ blocks: [{ type: "section", text: { type: "mrkdwn", text: "rendered" } }] }));
  await postNotice(s.connector, { conversationId: "c", text: "line", ui: card(), blocks: [{ type: "divider" }], card: { legacy: true }, chatCard: { legacy: true } });
  assert.equal(s.cards.length, 0);
  assert.deepEqual(s.posts[0].blocks, [{ type: "section", text: { type: "mrkdwn", text: "rendered" } }]);
  assert.equal(s.posts[0].text, "line");
  // Blocks are part of the post, so a private notice keeps them.
  await postNotice(s.connector, { conversationId: "c", text: "mine", ui: card(), ephemeralTo: "U1" });
  assert.deepEqual([s.posts[1].ephemeralTo, Boolean(s.posts[1].blocks)], ["U1", true]);
});

test("where no card can be shown the whole card is posted as words; a connector without a renderer keeps the caller's line", async () => {
  for (const renderUi of [() => null, () => { throw new Error("card too large"); }]) {
    const s = surface(renderUi);
    const mentions = [{ type: "mention", text: "<at>Ada</at>", mentioned: { id: "29:ada", name: "Ada" } }];
    await postNotice(s.connector, { conversationId: "c", text: "deploy done", ui: card(), mentions });
    assert.equal(s.cards.length, 0);
    const [post] = s.posts;
    assert.match(post.text, /Deploy finished/);
    assert.match(post.text, /All \*\*green\*\*\./);
    assert.match(post.text, /<at>Ada<\/at>/, "a person is their mention entity's tag, which rides the post");
    assert.match(post.text, /https:\/\/example\.com\/run\/1/, "every link written out");
    assert.deepEqual(post.mentions, mentions);
  }
  const legacy = surface();
  await postNotice(legacy.connector, { conversationId: "c", text: "deploy done", ui: card() });
  assert.equal(legacy.posts[0].text, "deploy done");
  await postNotice(legacy.connector, { conversationId: "c", ui: card() });
  assert.match(legacy.posts[1].text, /Deploy finished/, "with no line at all, the card's words");
});

test("a private notice is never a shared card: it gets the card's words", async () => {
  const s = surface((ui) => ({ card: renderChatCard(ui, { capabilities: { buttons: true } }) }));
  await postNotice(s.connector, { conversationId: "c", text: "only you", ui: card(), ephemeralTo: "users/1" });
  assert.equal(s.cards.length, 0);
  assert.equal(s.posts[0].ephemeralTo, "users/1");
  assert.match(s.posts[0].text, /Deploy finished/);
});

test("a placeholder never reaches a chat system through a card: the card and what was rendered from it are redacted", async () => {
  const placeholder = mintPlaceholder({ scope: "channel" });
  const leaky = uiCard({ ref: "abc123", title: "Token", text: `token ${placeholder}`, body: [{ kind: "text", md: `value ${placeholder}` }] });
  const rendered: any[] = [];
  const cardSide = surface((ui) => { rendered.push(ui); return { card: { echo: `${ui.body[0].md} ${placeholder}` } }; });
  await postNotice(cardSide.connector, { conversationId: "c", text: `line ${placeholder}`, ui: leaky });
  await postNotice(cardSide.connector, { conversationId: "c", ui: leaky });
  assert.equal(cardSide.cards[1].text, "token [REDACTED]", "without a line, the card's own fallback text is redacted too");
  assert.doesNotMatch(JSON.stringify(rendered), /cgph_/, "the renderer never sees the placeholder");
  assert.doesNotMatch(JSON.stringify(cardSide.cards), /cgph_/, "nor does the posted card or its line");
  const wordSide = surface(() => null);
  await postNotice(wordSide.connector, { conversationId: "c", ui: leaky });
  assert.doesNotMatch(JSON.stringify(wordSide.posts), /cgph_/);
  const repaint = surface();
  await updateNoticeUi(repaint.connector, { conversationId: "c", messageId: "m", ui: leaky, text: `done ${placeholder}` });
  assert.doesNotMatch(JSON.stringify(repaint.updates), /cgph_/);
});

test("updateNoticeUi repaints a card or a settled notice through updateUi, and says when it cannot", async () => {
  const s = surface();
  assert.equal(await updateNoticeUi(s.connector, { conversationId: "c", messageId: "m1", ui: card() }), true);
  assert.equal(await updateNoticeUi(s.connector, { conversationId: "c", messageId: "m2", ui: { title: "Queued message", text: "❌ Cancelled." }, text: "Cancelled" }), true);
  assert.deepEqual(s.updates.map((update) => [update.messageId, update.ui.title, update.text]),
    [["m1", "Deploy finished", "Deploy finished: all green"], ["m2", "Queued message", "Cancelled"]]);
  assert.deepEqual([s.updates[1].ui.text, s.updates[1].ui.actions], ["❌ Cancelled.", []], "a settled notice becomes the model's notice card");
  const { updateUi, ...rest } = s.connector;
  assert.equal(await updateNoticeUi(rest, { conversationId: "c", messageId: "m3", ui: card() }), false);
  assert.equal(await updateNoticeUi(s.connector, { conversationId: "c", messageId: "m3" }), false);
});

test("postDirectMessage carries the card into the person's direct message", async () => {
  const s = surface((ui) => ({ card: renderTeamsCard(ui).card }));
  await postDirectMessage(s.connector, { userId: "29:ada", text: "not acknowledged", ui: card() });
  assert.deepEqual([s.cards[0].conversationId, s.cards[0].text], ["dm-29:ada", "not acknowledged"]);
});

function slackClient() {
  const posts: any[] = [], updates: any[] = [];
  return { posts, updates, client: { chat: {
    postMessage: async (payload: any) => { posts.push(payload); return { ts: "1700000000.000001" }; },
    postEphemeral: async (payload: any) => { posts.push(payload); return {}; },
    update: async (payload: any) => { updates.push(payload); return {}; },
  } } };
}

test("Slack's connector renders the card as Block Kit on an ordinary post and repaints it with chat.update", async () => {
  const slack = slackClient();
  // (The factory's JSDoc names only teamId; the descriptor is what every real caller passes.)
  const connector = (createSlackConnector as any)(slack.client, { capabilities: slackAdapter.capabilities });
  const reminder = reminderAckUi({ ackId: "0123abcd", heading: "⏰ Reminder", body: "rotate the keys", reaction: ":white_check_mark:", person: "U012ABCDEF" });
  await postNotice(connector, { conversationId: "C1", text: "<@U012ABCDEF> ⏰ *Reminder:* rotate the keys", ui: reminder });
  const [posted] = slack.posts;
  assert.equal(posted.text, "<@U012ABCDEF> ⏰ *Reminder:* rotate the keys", "the Slack line and its ping are unchanged");
  const buttons = posted.blocks.filter((block: any) => block.type === "actions").flatMap((block: any) => block.elements);
  assert.deepEqual(buttons.map((button: any) => [button.action_id, button.text.text, JSON.parse(button.value)]), [["cgui:reminder.ack:0", "Acknowledge", { r: "0123abcd" }]]);
  assert.match(JSON.stringify(posted.blocks), /<@U012ABCDEF>/, "the notified person is mentioned on the card too");
  assert.match(JSON.stringify(posted.blocks), /Choose Acknowledge, or react :white_check_mark:\./);

  await updateNoticeUi(connector, { conversationId: "C1", messageId: "1700000000.000001", ui: { title: "Queued message", text: "❌ Cancelled." } });
  assert.equal(slack.updates[0].ts, "1700000000.000001");
  assert.ok(Array.isArray(slack.updates[0].blocks) && slack.updates[0].blocks.length > 0);
  assert.equal(slack.updates[0].blocks.some((block: any) => block.type === "actions"), false, "a settled notice has nothing to click");
});

test("keepText: on Slack the notice's own line, live mentions and formatting included, is what the card shows above its button", async () => {
  const slack = slackClient();
  const connector = (createSlackConnector as any)(slack.client, { capabilities: slackAdapter.capabilities });
  const line = "<!channel> ⏰ *Reminder:* ask <@U0ABC123> and <!here> to *ship* the release\n\n_Choose Acknowledge, or react :eyes:._";
  const reminder = reminderAckUi({ ackId: "0123abcd", heading: "⏰ Reminder", body: "ask @U0ABC123 and @here to *ship* the release", reaction: ":eyes:" });
  await postNotice(connector, { conversationId: "C1", text: line, ui: reminder, keepText: true });
  const [posted] = slack.posts;
  assert.equal(posted.text, line, "the notification text is the line");
  assert.deepEqual(posted.blocks[0], { type: "section", text: { type: "mrkdwn", text: line } },
    "the visible card carries the @channel ping, the author's live mentions and their Slack bold, unescaped");
  assert.equal(posted.blocks.some((block: any) => block.type === "header"), false, "the line stands for the title and body");
  assert.doesNotMatch(JSON.stringify(posted.blocks), /_ship_/);
  const buttons = posted.blocks.filter((block: any) => block.type === "actions").flatMap((block: any) => block.elements);
  assert.deepEqual(buttons.map((button: any) => [button.action_id, JSON.parse(button.value).r]), [["cgui:reminder.ack:0", "0123abcd"]]);

  // Without keepText the card is drawn from the model as before (header, escaped body).
  await postNotice(connector, { conversationId: "C1", text: line, ui: reminder });
  assert.equal(slack.posts[1].blocks[0].type, "header");

  // A chat system that shows the line beside its card anyway draws the card unchanged.
  const seen: any[] = [];
  const teams = surface((ui, options) => { seen.push(options.lead); return { card: renderTeamsCard(ui, options).card }; });
  await postNotice(teams.connector, { conversationId: "c", text: "line", ui: reminder, keepText: true });
  assert.deepEqual([teams.cards[0].text, teams.cards[0].card], ["line", renderTeamsCard(reminder).card]);
  assert.deepEqual(seen, ["line"]);
});

test("every chat system whose clicks reach the gateway offers Acknowledge on a reminder, Slack included", () => {
  assert.equal(reminderAckButtons("C0123ABCD"), true, "Slack");
  assert.equal(reminderAckButtons("teams:19:a@thread.tacv2"), true, "Teams");
  // Google Chat's buttons are a fact of its live connection (an HTTP endpoint delivers clicks).
  assert.equal(reminderAckButtons("gchat:spaces/AAA"), false, "Google Chat with no connection receiving clicks");
});

test("an acknowledged reminder's notices are repainted through the clicked connection, or the live one when the click carries none", async () => {
  const ack = { id: "0123abcd", channelId: "C0ACKS", messageTs: "1.1", messageTsList: ["1.1", "1.2"], title: "rotate the keys" };
  const given = surface();
  assert.equal(await closeReminderCards(given.connector, ack, "Ada"), 2);
  assert.deepEqual(given.updates.map((update) => [update.conversationId, update.messageId, update.text, update.ui.actions.length]),
    [["C0ACKS", "1.1", "✅ Acknowledged by Ada", 0], ["C0ACKS", "1.2", "✅ Acknowledged by Ada", 0]]);

  const live = surface();
  registerTransport("slack", { getConnector: () => live.connector });
  try {
    assert.equal(await closeReminderCards(null, ack, "Bo"), 2, "a Slack click carries no connector: the live Slack connection repaints");
    assert.match(JSON.stringify(live.updates[0].ui), /Acknowledged by Bo — reminder closed\./);
  } finally { unregisterTransport("slack"); }

  // A line written in Slack's markup is shown as words on the closed card, never as raw markup.
  const marked = surface();
  await closeReminderCards(marked.connector, { ...ack, title: "ask <@U0ABC123> and <!here> to ship" }, "Ada");
  assert.match(JSON.stringify(marked.updates[0].ui.body), /ask @U0ABC123 and @here to ship/);
});

test("a ✅ on a Slack reminder repaints its notices too, through the live Slack connection", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/slack/handlers/reactions.ts", import.meta.url), "utf8");
  const branch = source.slice(source.indexOf("const ack = findAckByMessage(channelId, event.item?.ts);"), source.indexOf("Core completion reactions"));
  assert.ok(branch.length > 0, "the reaction branch is found");
  assert.match(branch, /deleteAck\(ack\.id\)[\s\S]*closeReminderCards\(null, ack, by\)/);
});

test("the background-work cards are the neutral model: a started notice and a status, each naming its job", () => {
  const job = "0f1e2d3c-aaaa-bbbb-cccc-111122223333";
  const started = backgroundStartedUi({ id: job, kind: "shell", label: "build" });
  assert.equal(started.ref, job);
  assert.deepEqual(started.actions.map((action: any) => [action.action, action.label]), [["bgjob.status", "Check status"]]);
  const running = backgroundStatusUi({ state: "running", id: job, kind: "shell", label: "build", runtimeMs: 1000, maxMs: 60_000, recent: "ok" });
  assert.deepEqual(running.actions.map((action: any) => action.label), ["Refresh"]);
  const finished = backgroundStatusUi({ state: "finished", id: job, recent: "done" });
  assert.deepEqual(finished.actions, [], "nothing to refresh once it has finished");
});
