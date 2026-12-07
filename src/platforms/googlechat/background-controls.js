// Google Chat access to background work: the Cards v2 "Check status" button on a job's started
// notice, and `/jobs` listing what is running in this conversation. Same gate as Slack's button
// and Teams': an admin or an approved user this conversation admits; a job is
// reported only for the conversation Google's verified click envelope names, never one the card
// data names. Every answer is a private message only the clicker (or the /jobs sender) sees.
//
// The button's decision is the card action router's `bgjob.status` (gateway/card-actions.ts); this
// module keeps the status card's Chat look and its private delivery (./ui-actions.ts).
import {
  BACKGROUND_ACCESS_DENIED, BACKGROUND_STATUS_ACTION, backgroundAccessEntry, backgroundJobLine, backgroundJobsText, listBackgroundJobs,
} from "../../gateway/background-status.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { chatAction, chatButtons, chatCard, chatText } from "./cards.js";
import { chatViewer, routeChatCardClick } from "./ui-actions.ts";

// The router's status card (headline, recent activity, Refresh while the job lives) as Google Chat
// has always shown it: the headline's own `**bold**`
// as <b>, each later line a paragraph, and the Refresh button naming the job as `id`.
export function chatStatusCard(card) {
  const [headline, ...rest] = card.body;
  const line = chatText(headline?.md ?? card.text);
  line.textParagraph.text = line.textParagraph.text.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  const live = card.actions.length > 0 && card.ref;
  return chatCard(card.title, [line, ...rest.map(item => chatText(item.text ?? item.md)),
    ...(live ? [chatButtons([chatAction("Refresh", BACKGROUND_STATUS_ACTION, "", { id: card.ref })])] : [])]);
}

// The status line as Chat shows it: escaped by chatText, then only the line's own `**bold**` as <b>.
const chatLine = text => {
  const widget = chatText(text);
  widget.textParagraph.text = widget.textParagraph.text.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  return widget;
};

// `/jobs`: one line per job and a status button for each of the first five. A neutral card names one
// record, and this list names one per button, so it is Chat's own card over the shared lines.
export function backgroundJobsChatCard(list) {
  if (!list.length) return chatCard("Background work", [chatText("No background jobs are running in this conversation.")]);
  return chatCard(`Background work in this conversation (${list.length})`, [
    ...list.slice(0, 10).map(job => chatLine(backgroundJobLine(job))),
    chatButtons(list.slice(0, 5).map(job => chatAction(`Status: ${String(job.label).slice(0, 40)}`, BACKGROUND_STATUS_ACTION, "", { id: job.id }))),
  ]);
}

export function createGoogleChatBackgroundControls({ connector, list = listBackgroundJobs, log = console, route = routeCardAction } = {}) {
  // Process-local: the private status cards this process posted, so a Refresh repaints its own
  // card instead of adding another. After a restart a Refresh simply posts a fresh private card.
  const statusCards = new Set();
  const remember = messageId => {
    if (!messageId) return;
    statusCards.add(messageId);
    while (statusCards.size > 1000) statusCards.delete(statusCards.values().next().value);
  };

  const cardRoute = {
    actions: [BACKGROUND_STATUS_ACTION],
    look: {
      // A refusal is the plain line; a status is its card.
      answer: (_event, result) => (result.denied || !result.reply?.card ? null : chatStatusCard(result.reply.card)),
      // A Refresh on a private status card this process posted repaints that card; any other click
      // posts a fresh private one.
      async deliver(event, card) {
        if (statusCards.has(event.messageId)) {
          try { await connector.updateCard({ conversationId: event.rawConversationId, messageId: event.messageId, card, text: "" }); return; }
          catch (error) { log.warn?.(`[googlechat] background status refresh failed: ${error?.message || error}`); }
        }
        const sent = await connector.postCard({ conversationId: event.rawConversationId, threadKey: event.threadKey, privateTo: chatViewer(event), card, text: "" });
        remember(sent?.messageId);
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  // `event` is the verified, normalized click (controls.onCard has already checked its names).
  const onAction = (event, { action = BACKGROUND_STATUS_ACTION, data }) => routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });

  // `/jobs`: the conversation's running work, each with its own status button, shown privately to
  // the sender; the text list is the fallback when a private card cannot be delivered.
  async function command({ message, reply }) {
    if (message.trigger === "reaction" || !/^\/jobs\s*$/i.test(String(message.text || "").trim())) return false;
    const entry = await backgroundAccessEntry(message.conversationId, message.userId);
    if (!entry) { await reply(BACKGROUND_ACCESS_DENIED); return true; }
    const jobs = list(entry.slug);
    const viewer = message.raw?.senderName || "";
    if (typeof connector.postCard === "function" && /^users\/[A-Za-z0-9_-]+$/.test(viewer)) {
      try {
        await connector.postCard({ conversationId: message.rawConversationId, threadKey: message.threadKey, privateTo: viewer,
          card: backgroundJobsChatCard(jobs), text: "" });
        return true;
      } catch (error) { log.warn?.(`[googlechat] /jobs card could not be posted: ${error?.message || error}`); }
    }
    await reply(backgroundJobsText(jobs));
    return true;
  }

  return { onAction, command, cardRoute };
}
