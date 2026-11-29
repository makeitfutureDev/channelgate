import { indexSlackFork } from "../gateway/slack-threads.js";
import { setThreadRuntimeOverrides } from "../gateway/thread-engine.js";
import { renameAgentSession, setAgentSessionStatus, nativeSessionStatus, slackSafeSessionTitle } from "./agent-sessions.js";
import { pendingForkThreads } from "./fork-state.js";
import { logEvent } from "../util/logger.js";

export async function forkPermalink(client, channel, ts) {
  try {
    const result = await client.chat.getPermalink({ channel, message_ts: ts });
    if (result?.permalink) return result.permalink;
  } catch { /* fallback is a valid Slack archive URL */ }
  return `https://slack.com/archives/${channel}/p${String(ts).replace(".", "")}`;
}

// Both fork entry points use the same root, Activity ownership, settings and backlink setup.
// onCreated journals the remote root BEFORE any later step can fail; never retry an uncertain POST.
// `licensePool` is the rest of the source's license selection ("" | "any" | [ids]): a fork keeps
// moving between the same licenses its source could.
export async function createForkThread(client, { channelId, slug, sourceThreadTs, authorId, botUserId, title, activityTitle,
  sourceUrl, handoffNote = "", engine, licensePool = "", model, effort, clean, onCreated = async () => {} }) {
  const root = await client.chat.postMessage({ channel: channelId, text: `↪️ <@${authorId}> Fork: ${title}`, unfurl_links: false, unfurl_media: false });
  if (!root?.ts) throw new Error("Slack did not return a thread timestamp for the fork; creation is uncertain. Do not retry automatically.");
  const forkKey = String(root.ts), pendingKey = `${slug}::${forkKey}`;
  await onCreated(forkKey);
  if (!indexSlackFork({ channelId, slug, threadTs: forkKey, sourceThreadTs, creatorId: authorId, botUserId, title: activityTitle })) throw new Error("Could not record the fork's Activity ownership.");
  pendingForkThreads.add(pendingKey);
  try {
    // A bot-posted root has no agent session yet. Slack's rename returns session_not_found
    // until setStatus (or streaming) creates it, including in regular channel threads.
    // Keep the child guarded until both writes and its inherited settings are ready.
    const statusAccepted = await setAgentSessionStatus(client, { channel: channelId, threadTs: forkKey });
    await logEvent("slack_fork_session_initialized", {
      channel: channelId, slug, threadKey: forkKey, statusAccepted,
      nativeStatus: nativeSessionStatus(channelId, forkKey),
    });
    // The Activity label keeps its "Fork:" form; Slack's session title refuses `:` and most other
    // ASCII punctuation (invalid_name), so the native title is sent in the accepted form directly.
    await renameAgentSession(client, { channel: channelId, threadTs: forkKey, title: slackSafeSessionTitle(activityTitle) || activityTitle });
    setThreadRuntimeOverrides(slug, forkKey, { engine, licensePool, model, effort, clean });
    const request = await client.chat.postMessage({ channel: channelId, thread_ts: forkKey, text: `↪️ Fork of <${sourceUrl}|this thread>${handoffNote}`, unfurl_links: false, unfurl_media: false });
    if (!request?.ts) throw new Error("Slack did not return a message timestamp for the fork request.");
    return { forkKey, requestTs: String(request.ts) };
  } catch (error) {
    pendingForkThreads.delete(pendingKey);
    throw error;
  }
}
