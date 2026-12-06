// Teams access to background work: the "Check status" button on a job's started notice, and the
// `/jobs` command listing what is running in this conversation. Same gate as Slack's button and
// /status: an admin or an approved user this conversation admits; the job must
// belong to the conversation Teams' verified envelope names, never one the card data names.
//
// The button's decision is the card action router's `bgjob.status` (gateway/card-actions.ts); this
// module keeps the status card's Teams look and answers a legacy Submit client privately.
import {
  BACKGROUND_ACCESS_DENIED, BACKGROUND_STATUS_ACTION, backgroundAccessEntry, backgroundJobLine, backgroundJobsText, listBackgroundJobs,
} from "../../gateway/background-status.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeTeamsCardClick } from "./ui-actions.ts";

const block = (text, extra = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
const statusButton = (id, title = "Refresh") => ({ type: "Action.Execute", title, verb: BACKGROUND_STATUS_ACTION,
  data: { cgAction: BACKGROUND_STATUS_ACTION, id }, fallback: { type: "Action.Submit", title, data: { cgAction: BACKGROUND_STATUS_ACTION, id } } });
const adaptive = (body, actions = []) => ({ type: "AdaptiveCard", version: "1.4", body, ...(actions.length ? { actions } : {}) });

// `/jobs`: one line per job and a status button for each of the first five. A neutral card names one
// record, and this list names one per button, so it is Teams' own card over the shared lines.
export function backgroundJobsCard(list) {
  if (!list.length) return adaptive([block("No background jobs are running in this conversation.")]);
  return adaptive([block(`**Background work in this conversation** (${list.length})`, { size: "Medium" }),
    ...list.slice(0, 10).map(job => block(backgroundJobLine(job)))],
  list.slice(0, 5).map(job => statusButton(job.id, `Status: ${String(job.label).slice(0, 40)}`)));
}

// The router's status card (headline, recent activity, Refresh while the job lives) as Teams has
// always shown it: no title, the activity in monospace.
export function teamsStatusCard(card) {
  const [headline, ...rest] = card.body;
  const actions = card.actions.length && card.ref ? [statusButton(card.ref)] : [];
  return { type: "AdaptiveCard", version: "1.4", body: [block(headline?.md ?? card.text), ...rest.map(item => block(item.text ?? item.md, { fontType: "Monospace", isSubtle: true }))],
    ...(actions.length ? { actions } : {}) };
}

export function createTeamsBackgroundControls({ connector, list = listBackgroundJobs, log = console, route = routeCardAction } = {}) {
  const admitted = backgroundAccessEntry;

  const cardRoute = {
    actions: [BACKGROUND_STATUS_ACTION],
    look: {
      async answer(interaction, result) {
        if (result.denied || !result.reply?.card) return null;
        // A legacy Submit client shows no invoke response: answer in the clicker's private chat, which
        // falls back to this conversation only when a private chat cannot be opened (as Slack does).
        if (!interaction.invokeName) {
          await connector.post({ conversationId: interaction.nativeConversationId, threadKey: interaction.threadKey,
            ephemeralTo: interaction.actorId, text: result.text })
            .catch(error => log.warn?.(`[msteams] background status delivery failed: ${error?.message || error}`));
        }
        return teamsStatusCard(result.reply.card);
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction, { respond }) => routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });

  // `/jobs`: the conversation's running background work, each with its own status button.
  async function command({ message, reply, replyCard }) {
    if (message.trigger === "reaction" || !/^\/jobs\s*$/i.test(message.text.trim())) return false;
    const entry = await admitted(message.conversationId, message.userId);
    if (!entry) { await reply(BACKGROUND_ACCESS_DENIED); return true; }
    const jobs = list(entry.slug);
    if (replyCard) {
      try { await replyCard({ card: backgroundJobsCard(jobs), text: backgroundJobsText(jobs) }); return true; }
      catch { /* the text list below is the same information */ }
    }
    await reply(backgroundJobsText(jobs));
    return true;
  }

  return { onAction, command, cardRoute };
}
