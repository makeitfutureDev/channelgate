import { getSlackThread, recordSlackThreadMessage, recordSlackThreadParticipation } from "../gateway/slack-threads.js";
import { syncThreadDoneMarker } from "./thread-done-marker.js";
import { mentionsBot } from "./message-normalize.js";
import { getChannelEntry } from "../config/store.js";
import { accessContext } from "./home-threads.js";
import { onConfigChange } from "../config/change-events.js";
import { forgetSlackThreadUserMessage, recordSlackThreadUserMessage, reviseSlackThreadUserMessage } from "../gateway/thread-user-message-store.ts";
import { slackMessageWords } from "./message-words.ts";

let accessVersion = 0;
onConfigChange(() => { accessVersion++; });

// Authorized original human activity joins/unhides the author's personal list. Only
// messages addressed to this agent reopen Done or resume Later: a mention or a DM.
export async function observeSlackThreadMessage(client, event, botUserId) {
  // An edit or a deletion of the message Activity's "Last message" column shows follows it there
  // (a thread root deleted under its replies arrives as an edit into a tombstone). Only the
  // recorded message is touched, so neither needs the admission check below.
  if (event.subtype === "message_deleted") {
    forgetSlackThreadUserMessage(event.channel, event.previous_message?.thread_ts ?? event.deleted_ts, event.deleted_ts);
    return;
  }
  if (event.subtype === "message_changed") {
    const edited = event.message;
    // The agent's own posts are edited many times while an answer streams; they are never recorded.
    if (!edited?.ts || edited.bot_id || edited.app_id || edited.user === botUserId) return;
    if (edited.subtype === "tombstone") forgetSlackThreadUserMessage(event.channel, edited.thread_ts ?? edited.ts, edited.ts);
    else reviseSlackThreadUserMessage(event.channel, edited.thread_ts ?? edited.ts, edited.ts, slackMessageWords(edited.text), { attachments: edited.files?.length > 0 });
    return;
  }
  if (event.subtype && !["file_share", "thread_broadcast", "bot_message", "me_message"].includes(event.subtype)) return;
  const threadTs = event.thread_ts ?? event.ts;
  const human = Boolean(event.user) && event.user !== botUserId && !event.bot_id && !event.app_id && event.subtype !== "bot_message";
  const addressed = event.channel_type === "im" || mentionsBot(event.text, botUserId);
  const row = getSlackThread(event.channel, threadTs);
  let admitted = false;
  if (human && row) {
    // This observer runs before the message pipeline's admission gate. Recheck current
    // gateway/private/sudo access before allowing an inbound event to change saved choices.
    const version = accessVersion;
    const entry = await getChannelEntry(event.channel);
    const access = await accessContext(client, event.user);
    admitted = await access.allows(entry && { ...entry, channelId: event.channel }, threadTs)
      && version === accessVersion;
  }
  if (admitted) recordSlackThreadParticipation(event.channel, threadTs, event.user, event.ts);
  if (admitted && addressed) recordSlackThreadUserMessage(event.channel, threadTs, event.ts, slackMessageWords(event.text), { attachments: event.files?.length > 0 });
  const resumed = recordSlackThreadMessage(event.channel, threadTs, event.ts, { human: admitted && addressed });
  if (resumed) await syncThreadDoneMarker(client, event.channel, threadTs);
}
