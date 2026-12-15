export { engineIdAlternation, engineIdOfWord } from "../gateway/engine-directive.ts";
import { dispatchIncomingMessage } from "../gateway/message-flow.ts";
import { shouldAutoStartVoice } from "./voice-auto-trigger.js";
import { autoApproveSlackUser } from "../gateway/user-auto-approval.js";
// The message pipeline (extracted from slack/app.js — the 2026-08 restructure notes (internal repo) Phase 2.5): gating,
// authorization, canonical hydration, in-thread slash commands, attachment download, thread
// context replay, run orchestration and reply delivery for one inbound Slack message. The
// attachment stage, the thread-context replay, the in-thread commands, the runtime selection, the
// thread's queue, the run's preparation and the reply surface are typed modules under ./turn/;
// the slackMessages object below assembles them into the shared lifecycle's stages.
// processMessageEvent takes an explicit { botUserId, teamId } context instead of closing over
// connectAndWire scope, so the whole turn path is reachable by tests. app.js owns the Bolt app
// and event registrations and delegates here; this module must never import ./app.js.
import { SHARED_PERSONAL_COMMAND } from "../gateway/personal-commands.ts";
import { getChannelEntry, upsertChannelEntry, getChannelMeta, saveChannelMeta, patchChannelMeta, defaultChannelMeta, getUser, getUsers, setUser, isAdmin, isApproved } from "../config/store.js";
import { seedNamedMembers } from "../config/named-members.ts";
import { ensureChannelFolder } from "../gateway/folders.js";
import { asTurnSetupFailure } from "../gateway/turn-setup-failure.ts";
import { reportPreTurnFailure } from "../gateway/preturn-failure.ts";
import { adoptConversationName } from "../gateway/conversation-name.ts";
import { runMessage } from "../gateway/run.js";
import { isAuthorized, authorizationDenialReason, accessRequestReply } from "../gateway/modes.js";
import { requestAccessOnRefusal } from "../gateway/access-requests.ts";

import { foregroundAudience, slackMessageTime } from "../gateway/foreground-audience.ts";
import { setThreadSudo, getThreadSudo } from "../gateway/thread-engine.js";
// The runtime pins a message sets are made in ./turn/runtime-selection.ts (a shortcut, through
// the settings layer by this intake's door, runtime-door.ts) and ./turn/in-thread-commands.ts
// (`/resume`); the harness-switch card a failed turn offers is the one every chat system draws
// (platforms/harness-switch-choice.ts, offered by ./turn/reply-surface.ts).
import { abortPooled } from "../engines/session-pool.js";
import { logEvent } from "../util/logger.js";
import { channelAccessOf } from "../config/channel-settings.ts";

import { isStopActiveCommand } from "../platforms/stop-active-command.ts";
import { ALREADY_FINISHED } from "../gateway/thread-turn-queue.ts";
import { runDeathRecovery } from "../engines/process-death.ts";
import { resumedTurnRequest } from "../gateway/turn-resume.ts";
import { logUnauthorizedMessage } from "../gateway/turn-hooks.ts";
import { isForceStopping } from "../gateway/shutdown.js";
import { loopStopNotice, stopLoops } from "../gateway/loops.js";

import { getTrustedBotApps, getDefaultChannelAccess, applyChannelTemplate, getDefaultNudges } from "../config/settings.js";
import { liftMentionSelector } from "../config/model-shortcuts.js";
import { extractSlackTables } from "./block-content.js";
import { hydrateSlackMessage } from "./attachments.js";
import { listConversationMemberIds } from "./members.js";

import { isIgnorable, isPendingCommand, isStopCommand, mentionsBot, parseNextCommand, parseSlashCommand, parseSudoCommand, stripMentions } from "./message-normalize.js";
export { isIgnorable, isStopCommand, mentionsBot, parseSlashCommand, stripMentions } from "./message-normalize.js";
import { claimMessageTrigger, runQueue } from "./message-lifecycle.js";
export { runQueue } from "./message-lifecycle.js";

import { attachmentFileName, downloadSlackFiles, shouldAnnounceDownload } from "./download.js";
import { classifyCarriedRootFiles, filterCarriedRootFiles, prepareSlackAttachments } from "./turn/attachments.ts";
import { fetchThreadContext, forkFallbackContextGetter, resolveUserName } from "./turn/thread-context.ts";
import { handleInThreadCommand, threadSlashCommand } from "./turn/in-thread-commands.ts";
import { selectRuntime } from "./turn/runtime-selection.ts";
import { abortRunsInChannel, threadLane, withSlackQueue } from "./turn/queue.ts";
import { fallbackContextFetcher, prepareSlackRun, retireQuestionCards } from "./turn/prepare-run.ts";
import { engineSwitchHint, modelRemedyHint, runFailureText, slackReplySurface } from "./turn/reply-surface.ts";

import { SUDO_DISABLED_TEXT, sudoOffButton } from "./sudo-button.js";
import { postNoticeWithMenu } from "../platforms/deliver.ts";
import { setAssistantStatus } from "./progress.js";
import { codeChannelReplyTarget, isCodeChannelMeta, syncCodeChannelMeta } from "../gateway/code-channels.js";
import { retireCancelledMessageControls, BUSY_THREAD_CHOICE_KIND } from "./busy-thread-choice.js";

import { pendingForkThreads, pendingForkSources } from "./fork-state.js";
import { holdBehindHeldMessages, holdForMembership } from "./membership-hold.ts";
import { deleteThreadMessages } from "./thread-delete.ts";

// The thread's run queue, the abort a `stop` and `/clear` share, and the thread's lane as the
// command registry reaches it live in ./turn/queue.ts; re-exported for the callers that read them
// from here.
export { abortRunsInChannel, threadLane };

// Abort in-flight runs in a channel/DM. When `threadKey` is given, only the run in that one thread
// is stopped (the common case — a `stop` message or 🛑 reaction inside a thread); when it's null the
// whole channel is swept (the `/stop` slash command). Posts "🛑 Stopped." (with the reply menu) in
// each stopped run's thread. A run whose answer was already going out when the stop arrived is not
// stopped (gateway/thread-turn-queue.ts claimStop): its thread is told so instead, never "Stopped".
// `onIdle`: called when the stop found nothing at all (nothing stopped, nothing finishing), for a
// caller that answers that itself. Returns how many were stopped.
export async function stopRunsInChannel(client, channelId, slug, byUser, threadKey = null, { onIdle = null } = {}) {
  const { pendingChoices, pendingQuestions, stoppedRuns, stoppedTurns, finishedRuns } = abortRunsInChannel(channelId, slug, byUser, threadKey);
  // Persist loop cancellation and outcome counts BEFORE any rate-limited Slack API can wait.
  const droppedLoops = stopLoops(channelId, threadKey);
  for (const turn of stoppedTurns) void logEvent("run_stopped", { channel: channelId, author: byUser, slug, ...turn });
  if (stoppedTurns.length || pendingChoices.length || pendingQuestions.length || droppedLoops.length) {
    void logEvent("run_stop_requested", { channel: channelId, author: byUser, slug, threadKey,
      runs: stoppedTurns.length, queued: stoppedTurns.filter((turn) => turn.state === "queued").length,
      choices: pendingChoices.length, questions: pendingQuestions.length, loops: droppedLoops.length });
  }
  const deliveries = [];
  const stopped = pendingChoices.length + pendingQuestions.length + stoppedRuns.length;
  retireQuestionCards(client, pendingQuestions);
  deliveries.push(retireCancelledMessageControls(pendingChoices, client));

  // All work is now terminal. User-facing cleanup may safely wait on Slack, grouped per thread so
  // a burst of pending cards produces one notice instead of a rate-limit-amplifying message storm.
  const pendingByThread = new Map();
  for (const questionThread of new Set(pendingQuestions.map((record) => record.threadKey))) {
    deliveries.push(client.chat.postMessage({
      channel: channelId,
      thread_ts: questionThread,
      text: "🛑 Cancelled pending questions. Their old buttons can no longer continue this conversation.",
    }).catch(() => {}));
  }
  for (const pending of pendingChoices) {
    const kind = pending.kind || BUSY_THREAD_CHOICE_KIND;
    const key = `${pending.threadKey}\n${kind}`;
    pendingByThread.set(key, (pendingByThread.get(key) || 0) + 1);
  }
  for (const [key, count] of pendingByThread) {
    const [pendingThread, kind] = key.split("\n");
    const noun = kind === BUSY_THREAD_CHOICE_KIND
      ? `busy-thread ${count === 1 ? "message choice" : "message choices"}`
      : `harness-switch ${count === 1 ? "prompt" : "prompts"}`;
    deliveries.push(client.chat.postMessage({
      channel: channelId,
      thread_ts: pendingThread,
      text: `🛑 Discarded ${count} pending ${noun}.`,
    }).catch(() => {}));
  }

  // A stop ends the turn, so the notice carries the reply menu every answer ends with.
  for (const runThread of stoppedRuns) {
    // A thread whose running request had finished is told that below, never "Stopped".
    if (finishedRuns.includes(runThread)) continue;
    void setAssistantStatus(client, channelId, runThread, "");
    deliveries.push(postNoticeWithMenu(client, { channel: channelId, threadKey: runThread, text: "🛑 Stopped.", authorId: byUser })
      .catch(() => {}));
  }
  // A native loop lives in the SCHEDULE store, not the run registry: between ticks there is
  // nothing in-flight for abortRunsInChannel to find, so stopping only running turns would leave
  // the thread waking up again — the stop read as ignored. Every stop entry point (a `stop`
  // message, the 🛑 reaction, the `/stop` sweep) funnels through here, so the loop ends whichever
  // one the user reached for; a null threadKey means the channel-wide sweep, which ends them all.
  const droppedByThread = new Map();
  for (const row of droppedLoops) droppedByThread.set(row.threadTs, (droppedByThread.get(row.threadTs) || 0) + 1);
  for (const [loopThread, count] of droppedByThread) {
    deliveries.push(client.chat.postMessage({
      channel: channelId,
      thread_ts: loopThread,
      text: loopStopNotice(count),
    }).catch(() => {}));
  }

  // The turn had finished before the stop arrived: its answer is on its way, and the person is
  // told that rather than "Stopped" (or "nothing is running") beside it.
  for (const finishedThread of finishedRuns) {
    const cancelled = stoppedRuns.includes(finishedThread) ? " Work waiting behind it was cancelled." : "";
    deliveries.push(client.chat.postMessage({ channel: channelId, thread_ts: finishedThread, text: ALREADY_FINISHED + cancelled }).catch(() => {}));
  }

  const total = stopped + droppedLoops.length;
  if (onIdle && !total && !finishedRuns.length) deliveries.push(Promise.resolve().then(onIdle).catch(() => {}));
  await Promise.all(deliveries);
  return total;
}

// How (if at all) a failed run recovers automatically is the harness layer's classification
// (engines/process-death.ts); the one bounded resume itself is the shared lifecycle's
// (gateway/turn-resume.ts). Re-exported for the callers that read it from here.
export { runDeathRecovery };

// The run's preparation and its reply surface live in ./turn/prepare-run.ts and
// ./turn/reply-surface.ts; re-exported for the callers and tests that read them from here.
export { fallbackContextFetcher };
export { engineSwitchHint, modelRemedyHint, runFailureText };

// The downloader itself lives in ./download.js (shared with the on-demand `conversation_download_file`
// tool); re-exported here so the pipeline stays the documented home of the pre-run path.
export { downloadSlackFiles, shouldAnnounceDownload, attachmentFileName };

// The attachment stage and the thread-context replay live in ./turn/attachments.ts and
// ./turn/thread-context.ts; re-exported so callers and tests keep importing them from here.
export { classifyCarriedRootFiles, filterCarriedRootFiles };
export { fetchThreadContext, forkFallbackContextGetter, resolveUserName };

// The /delete command's Slack engine lives in ./thread-delete.ts (the decision is the registry's,
// src/gateway/delete-command.ts); re-exported for the callers and tests that read it from here.
export { deleteThreadMessages };

// Only these four are conversation kinds Slack itself reported. Anything else on an event —
// absent (a synthetic slash-command/reaction event), or a membership-event letter ("C"/"G") — is
// NOT authoritative and must not be stored as one.
const REAL_CHANNEL_TYPES = new Set(["im", "mpim", "channel", "group"]);

// Derive the kind from what conversations.info says, in the message-event vocabulary. Fails closed:
// unless Slack explicitly reports the channel as NOT private, the kind stays unknown ("") — and an
// unknown kind is treated as private everywhere downstream.
function conversationKind(c = {}) {
  if (c.is_im) return "im";
  if (c.is_mpim) return "mpim";
  if (c.is_private === true) return "group";
  if (c.is_private === false) return "channel";
  return "";
}

export async function resolveConversation(client, event) {
  // A guessed type is worse than no type: it can relabel a private channel as public. Take the
  // event's channel_type only when it is a real Slack value, otherwise ask conversations.info.
  const channelType = REAL_CHANNEL_TYPES.has(event.channel_type) ? event.channel_type : "";
  if (channelType === "im") return { name: `dm-${event.user}`, type: "im", isDM: true };
  try {
    const info = await client.conversations.info({ channel: event.channel });
    const c = info.channel ?? {};
    const name = c.name ? `#${c.name}` : event.channel;
    return { name, type: channelType || conversationKind(c), isDM: false };
  } catch {
    // No usable event type AND no lookup → the kind is genuinely unknown; say so rather than
    // defaulting to the public value.
    return { name: event.channel, type: channelType, isDM: false };
  }
}

// Add the channel's MakeItFuture (approved) members to its allowedUsers list. Idempotent —
// unions with what's already there. Skipped for DMs (no member roster to seed). Returns the
// (possibly updated) meta.
export async function syncAllowedFromMembers(client, channelId, slug, meta) {
  if (meta.isDM) return meta;
  // Only seed the approved-member roster when the channel actually grants approved members access
  // (the "approved" policy). Under "admins"/"none", seeding would defeat the restriction — leave
  // allowedUsers as the explicit manual-grant list only.
  if (channelAccessOf(meta) !== "approved") return meta;
  let members;
  try {
    members = await listConversationMemberIds(client, channelId);
  } catch (e) {
    console.log(`[slack] member list failed for ${slug}: ${e.message}`);
    return meta;
  }
  const users = await getUsers();
  const listed = new Set(meta.allowedUsers || []);
  const fresh = members.filter((id) => users[id]?.approved && !listed.has(id));
  if (!fresh.length) return meta;
  // The shared seed (config/named-members.ts) decides again inside the write, against the policy
  // and each person's approval as stored at that instant: the record handed in here was read
  // before the roster call, and a conversation narrowed (or a person un-approved) since then must
  // not be seeded. It adds users only and never throws for anyone else.
  const seeded = await seedNamedMembers(slug, fresh);
  if (!seeded) return meta;
  await ensureChannelFolder(slug, seeded.meta);
  console.log(`[slack] ${slug}: added ${seeded.added.length} MakeItFuture member(s) to allowedUsers`);
  return seeded.meta;
}

// Is this Slack conversation a registered code channel? Read-only; used by the mention gate for
// the un-mentioned channel messages it would otherwise drop.
async function isCodeChannelConversation(channelId) {
  try {
    const entry = await getChannelEntry(channelId);
    if (!entry) return false;
    return isCodeChannelMeta(await getChannelMeta(entry.slug));
  } catch {
    return false;
  }
}

// Ensure the conversation is registered (index + default meta + provisioned folder). Returns
// { entry, meta }. A brand-new channel is seeded with its current MakeItFuture members.
export async function ensureRegistered(client, event) {
  // Stamp the surface explicitly. Reading a missing platform falls back to Slack (every row
  // written before multi-platform support is a Slack row), but a channel registered TODAY should
  // say so rather than depend on that fallback.
  const info = { ...(await resolveConversation(client, event)), platform: "slack" };
  const entry = await upsertChannelEntry(event.channel, info);
  let meta = await getChannelMeta(entry.slug);
  const isNew = !meta;
  if (!meta) {
    meta = applyChannelTemplate(defaultChannelMeta({ channelId: event.channel, ...info }));
    if (!info.isDM) meta.access = getDefaultChannelAccess(); // capture the org default at join
    if (info.isDM) meta.dmUserId = event.user; // remember the peer for name resolution
    await saveChannelMeta(entry.slug, meta);
  } else if (info.isDM && !meta.dmUserId && event.user) {
    meta = await patchChannelMeta(entry.slug, { dmUserId: event.user }); // backfill old DMs
  }
  // The stored name follows Slack's current one (the shared rule Teams and Google Chat use too).
  // A failed conversations.info falls back to the raw channel id, which is no name: never adopt it.
  const adopted = await adoptConversationName(entry.slug, meta, info.name !== event.channel ? info.name : "");
  meta = adopted.meta;
  // A code channel is a CHILD of the channel it was opened from: its policy, secrets, skills and
  // folder are the origin's, re-projected on every message so a change there reaches it at once.
  meta = await syncCodeChannelMeta(entry.slug, meta);
  // A folder that cannot be prepared stops the message in one plain sentence (the catch in
  // processMessageEvent says it; gateway/turn-setup-failure.ts words it).
  try {
    await ensureChannelFolder(entry.slug, meta, { renamedFrom: adopted.renamedFrom });
  } catch (error) {
    throw asTurnSetupFailure(error, entry.slug);
  }
  // Seed allowedUsers from the channel's MIF members the first time we see a channel.
  if (isNew && !info.isDM) meta = await syncAllowedFromMembers(client, event.channel, entry.slug, meta);
  return { entry, meta };
}

export // Record a Slack author in users.json the first time we see them, resolving a display name so
// the admin UI has a populated list to grant access / set Composio tokens against.
async function ensureUserKnown(client, userId) {
  const existing = await getUser(userId);
  if (existing) {
    // One-time lazy migration for rows created before reminders became a user preference.
    if (typeof existing.nudges !== "boolean") await setUser(userId, { nudges: getDefaultNudges() });
    return;
  }
  let name = userId;
  try {
    const info = await client.users.info({ user: userId });
    name = info.user?.profile?.display_name || info.user?.real_name || info.user?.name || userId;
  } catch {
    /* missing users:read scope — fall back to the id */
  }
  await setUser(userId, { name, nudges: getDefaultNudges() });
}

  // Core message processing, shared by the `message` event and the 🤖 reaction (which treats a
  // reacted message as if the bot had been mentioned). `bypassMention` skips the channel mention
  // gate — the reaction itself is the mention.
// `engineChoice` / `engineChoiceSwitch` / `engineChoiceId` / `onEngineChoiceAccepted`: a click on the
// harness-switch card re-entering with the original event (Slack's replay hook,
// src/slack/engine-switch-choice.js) — run it on `engineChoice`, pin the thread there when
// `engineChoiceSwitch`, and hand the pending row over exactly like a busy-thread choice.
export async function processMessageEvent(event, client, options = {}) {
  const { botUserId = "", bypassMention = false, dedupeTrigger = false } = options;
  // Capture original-message provenance before canonical hydration. Reaction and edit
  // adapters synthesize requests with another timestamp; they are not new human replies.
  const activityParticipantId = ["message", "app_mention"].includes(event.type) && !event.edited
    && !event.bot_id && !event.app_id && event.user !== botUserId
    && [undefined, "file_share", "thread_broadcast", "me_message"].includes(event.subtype) ? event.user : "";
  try {
    if (isIgnorable(event, botUserId, getTrustedBotApps())) return;
    // A message without a human author (e.g. a trusted-bot post carrying no `user`) can't be
    // authorized or attributed — skip it rather than minting an "undefined" user row and
    // replying to <@undefined>.
    if (!event.user) {
      console.log("[slack] message without an event.user (trusted bot post?) — ignoring");
      return;
    }
    const isDM = event.channel_type === "im";

    // Gating: DM responds always; everywhere else requires an explicit mention (unless bypassed).
    // A Slack code channel is the other exception: one agent session for the whole channel, where
    // everyone talks to the agent without a mention. Looked up only for the un-mentioned channel
    // messages that would otherwise be dropped here.
    const mentioned = isDM || bypassMention || mentionsBot(event.text, botUserId);
    // The third exception is the author's own voice auto-start setting: an un-mentioned voice
    // clip replied into a thread where this agent spoke last (src/slack/voice-auto-trigger.js).
    if (!mentioned && !(await isCodeChannelConversation(event.channel))) {
      if (!(await shouldAutoStartVoice(event, client, { botUserId, loadUser: getUser }))) return;
      logEvent("voice_auto_start", { channel: event.channel, author: event.user }).catch(() => {});
    }

    // A normal message and its app_mention companion are separate Slack envelopes. Claim their
    // shared message identity synchronously before either can start a turn.
    if (dedupeTrigger) {
      if (!claimMessageTrigger(event)) return;
    }

    const { entry, meta } = await ensureRegistered(client, event);
    // The gate is open, but this channel still holds messages from before it opened that are not
    // turns yet: wait behind them, so the channel's turns are accepted in the order they arrived.
    // (A channel the pass decided is gone already answered as archived inside ensureRegistered.)
    if (await holdBehindHeldMessages(event, client, options).catch(() => false)) return;
    await ensureUserKnown(client, event.user);
    await autoApproveSlackUser(client, event.user);
    // In a code channel the whole channel is one session and replies go TOP-LEVEL (or into the
    // thread the person used); everywhere else the message's own thread is both.
    const codeChannel = isCodeChannelMeta(meta);
    const { threadKey, replyTs } = codeChannel ? codeChannelReplyTarget(event) : { threadKey: event.thread_ts ?? event.ts, replyTs: event.thread_ts ?? event.ts };
    const threadOpts = replyTs ? { thread_ts: replyTs } : {};

    return await dispatchIncomingMessage({
      actorId: event.user, isDM, meta, slug: entry.slug, threadKey,
      denied: async (reason) => {
        if (reason === "unauthorized") {
          console.log(`[slack] access denied for author ${event.user} in ${entry.slug} — ignoring`);
          // The same audit event a refused Teams or Google Chat message leaves (platforms/ingest.js).
          await logUnauthorizedMessage({ channelId: event.channel, authorId: event.user, slug: entry.slug }, "slack");
          // In a channel, the refusal also posts the card that lets this person in: an admin's, to
          // approve them as a user, or the channel managers' for an approved user its policy leaves
          // out (gateway/access-requests.ts). A direct message gets no card.
          const asked = isDM ? {} : await requestAccessOnRefusal({
            channelId: event.channel, slug: entry.slug, meta, isDM, threadKey,
            requesterId: event.user, requesterName: (await getUser(event.user))?.name || "",
          });
          await client.chat.postMessage({
            channel: event.channel,
            ...threadOpts,
            text: accessRequestReply(`<@${event.user}>`, asked) || `Sorry <@${event.user}>, ${authorizationDenialReason(meta, isDM, {
              authorId: event.user, isAdminUser: await isAdmin(event.user), isApprovedUser: await isApproved(event.user),
            })}`,
          });
          return;
        }
        await logEvent("sudo_thread_message_rejected", { channel: event.channel, author: event.user, slug: entry.slug, threadKey });
        await client.chat.postMessage({
          channel: event.channel,
          ...threadOpts,
          text: "⛔ This is a sudo thread. Only organization admins can send messages or run work here.",
        });
      },
      admitted: (identity, processTurn) => slackMessages.admitted({
        client, event, options, activityParticipantId, entry, meta, codeChannel, threadKey, replyTs, threadOpts, isDM,
      }, identity, processTurn),
    });
  } catch (outer) {
    // Slack reconnected but has not confirmed the bot is still in this channel yet. Keep the
    // message and run it once that is settled, instead of dropping it with no reply.
    if (await holdForMembership(outer, event, client, options).catch(() => false)) return;
    // `setting_refused`: the settings layer refused a pin this message asked for (a shortcut, the
    // switch card, a directive), after the author was admitted — said in the layer's own words.
    if (outer?.code === "engine_selection_unavailable" || outer?.code === "license_registration_limit" || outer?.code === "setting_refused") {
      await client.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, text: outer.message });
      return;
    }
    // A failure before the turn started (registration, the folder, hydration, attachments, a
    // command's own step) is said once in the thread and audited, by the rule every chat system
    // shares (gateway/preturn-failure.ts), which also decides who may be told. A Slack Web API
    // failure is a post that could not be made (a read-only channel, say): posting again cannot
    // help, so it is only logged, as is whatever escaped a turn that had already started.
    if (!String(outer?.code || "").startsWith("slack_")
      && outer?.code !== "workspace_selection_conflict" && outer?.code !== "channel_engine_not_approved") {
      const handled = await reportPreTurnFailure({
        error: outer, channelId: event.channel, authorId: event.user, isDM: event.channel_type === "im", platform: "slack",
        say: (text) => client.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, text }),
      }).catch((reportError) => {
        console.error("[slack] pre-turn failure report failed:", reportError);
        return true;
      });
      if (handled) return;
    }
    console.error("[slack] handler error:", outer);
    // A selection the allow list refused at the write (the stored policy changed under a pick):
    // the pre-checks above answer the ordinary case, this keeps the rare one from being silent.
    if (outer?.code === "workspace_selection_conflict" || outer?.code === "channel_engine_not_approved") {
      try {
        // Registration can fail before the normal authorization gate. Do not disclose
        // configuration to an unauthorized author, or identify another private conversation.
        const entry = await getChannelEntry(event.channel);
        const meta = entry && await getChannelMeta(entry.slug);
        if (!meta || !isAuthorized(meta, event.user, event.channel_type === "im", {
          isAdminUser: await isAdmin(event.user), isApprovedUser: await isApproved(event.user),
        })) return;
        await client.chat.postMessage({
          channel: event.channel,
          thread_ts: event.thread_ts ?? event.ts,
          text: outer.code === "channel_engine_not_approved" ? outer.message
            : "⚠️ I couldn’t start: the linked working-folder setup could not be resolved. Ask a gateway admin to inspect the source conversation shown in Settings and repair its folder assignment. Then send your request again.",
        });
      } catch (notificationError) {
        console.error("[slack] handler error notification failed:", notificationError);
      }
    }
  }
}

// Slack-native operations for the shared gateway message flow. Each invocation owns its input
// and queue handle. A queued turn keeps those inputs through final reply delivery.
const slackMessages = {
  async admitted({
    client, event, options, activityParticipantId, entry, meta, codeChannel, threadKey, replyTs, threadOpts, isDM,
  }, { authorIsAdmin, authorApproved }, processTurn) {
    const {
      botUserId = "", teamId = "",
      questionSubmissionId = "", syntheticFork, queuedForkHandle,
    } = options;
    if (!syntheticFork && pendingForkThreads.has(`${entry.slug}::${threadKey}`)) {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "This fork is still starting. Please send your next message after its first reply." });
      return;
    }
    const earlyControl = stripMentions(event.text || "", botUserId);
    const cancelsFork = isStopCommand(earlyControl) || isStopActiveCommand(earlyControl) || parseSlashCommand(earlyControl)?.cmd === "clear";
    if (pendingForkSources.has(`${entry.slug}::${threadKey}`) && !cancelsFork) {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "A fork of this thread is starting. Please send your next message after the new thread appears." });
      return;
    }

    if (!syntheticFork && parseSudoCommand(earlyControl) && !authorIsAdmin) {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "Only organization admins can use `/sudo`." });
      return;
    }

    // Only an authorized trigger may spend Slack read/file API calls. Hydrate it from the exact
    // canonical message so omitted/incomplete attachment fields cannot produce a text-only agent
    // prompt, while keeping the original event as a non-fatal fallback.
    // A question continuation is an internal event containing the answers authenticated by its
    // Slack interaction handler. It is not a message Slack can hydrate: using the card timestamp
    // would replace the answers with the card's text and could carry unrelated attachments.
    if (!questionSubmissionId && !syntheticFork && !queuedForkHandle) event = await hydrateSlackMessage(event, client, {
      includeThreadFiles: async (message) => {
        const text = stripMentions(message.text, botUserId);
        const command = threadSlashCommand(text);
        // Recognized controls, including native /compact, never recover earlier thread files.
        // Compaction operates on the existing native history, not attachments.
        if (command?.cmd === "sudo") {
          const sudo = parseSudoCommand(text);
          if (sudo?.task && !sudo.invalid) return true;
        }
        if (command || isStopCommand(text) || isStopActiveCommand(text) || isPendingCommand(text) || SHARED_PERSONAL_COMMAND.test(text)) return false;
        // A queued task keeps its attachment context; bare /next needs the usage hint, not an
        // inferred old file masquerading as the missing task. Explicit current files still win.
        const next = parseNextCommand(text);
        return !next || Boolean(next.task);
      },
    });

    // A `:shortcut [:effort]` right after the bot mention counts wherever the mention sits in the
    // message; it is moved to the front, where the shortcut and effort selectors below read it.
    let prompt = liftMentionSelector(event.text, botUserId) ?? stripMentions(event.text, botUserId);
    const files = Array.isArray(event.files) ? event.files : [];
    const slackTables = extractSlackTables(event);
    if (!prompt && files.length === 0 && slackTables.length === 0) {
      await client.chat.postMessage({
        channel: event.channel,
        ...threadOpts,
        text: "Hi! Mention me with a question, task, or an image and I'll get on it.",
      });
      return;
    }

    const runKey = `${entry.slug}::${threadKey}`;
    // Synthetic question event IDs are stable idempotency keys, not numeric Slack timestamps.
    // Keep them for run identity while using an actual cutoff for history/failover context.
    const contextCurrentTs = questionSubmissionId ? Date.now() / 1000 : event.ts;

    // A sudo prefix changes the boundary before this same message enters the normal run path.
    // Read it from the canonical text, preserve prompt whitespace, and keep controls daemon-only.
    const sudo = !syntheticFork ? parseSudoCommand(prompt) : null;
    if (sudo) {
      const reply = (text) => client.chat.postMessage({ channel: event.channel, ...threadOpts, text });
      if (!authorIsAdmin) {
        await reply("Only organization admins can use `/sudo`.");
        return;
      }
      if (sudo.invalid) {
        await reply("Use `/sudo <message>`, `/sudo on [message]`, `/sudo off`, or `/sudo status`.");
        return;
      }
      const current = await getThreadSudo(entry.slug, threadKey);
      if (sudo.action === "status") {
        await reply(current
          ? "⚠️ Sudo is ON for this thread. Admin messages run directly on the gateway host as the daemon OS user; non-admin messages are rejected."
          : "Sudo is OFF for this thread. Runs use the channel's normal container runtime.");
        return;
      }
      const next = sudo.action === "on";
      if (current !== next) {
        if (runQueue.count(runKey) > 0) {
          await reply("This thread has running or queued work — stop it or wait for it to finish before changing `/sudo`.");
          return;
        }
        await setThreadSudo(entry.slug, threadKey, next);
        abortPooled(runKey); // retire an idle process created on the other side of the boundary
        await logEvent("sudo_thread_changed", { channel: event.channel, author: event.user, slug: entry.slug, threadKey, enabled: next });
        if (next) {
          // The notice carries the same 🔓 Sudo off button every reply menu in this thread leads with.
          const text = `⚠️ *Sudo enabled for this thread.* ${sudo.task ? "This request and later admin messages run" : "From the next message, the agent runs"} directly on the gateway host as the daemon OS user, with the host filesystem, processes, HOME, commands, and network available. There is no channel-container boundary. Only organization admins may message this thread; everyone else is rejected. Use \`/sudo off\` or the 🔓 Sudo off button to return to the container.`;
          await client.chat.postMessage({
            channel: event.channel, ...threadOpts, text,
            blocks: [
              { type: "section", text: { type: "mrkdwn", text } },
              { type: "actions", elements: [sudoOffButton(event.channel, replyTs || "", event.user)] },
            ],
          });
        } else {
          await reply(SUDO_DISABLED_TEXT);
        }
      } else if (!sudo.task) {
        await reply(next ? "⚠️ Sudo is already ON for this thread." : "Sudo is already OFF for this thread.");
      }
      if (!sudo.task) return;
      prompt = sudo.task;
    }

    const choice = foregroundAudience(prompt, { isDM, sudo: Boolean(sudo) || await getThreadSudo(entry.slug, threadKey),
      maySelect: !syntheticFork && !questionSubmissionId && !options.reactionId });
    if (choice.privateAccess && !choice.text && !files.length && !slackTables.length) {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "Use `/private <task>` to work with your personal access in this thread. Your reply is visible here." });
      return;
    }
    prompt = choice.text;
    // The typed in-thread commands: stop words, `pending`, the personal commands, the registry's
    // commands, Slack's own and the /next alias (src/slack/turn/in-thread-commands.ts). Read after
    // /sudo and before the shortcuts, directives and /clean below.
    const command = await handleInThreadCommand({
      client, event, options, entry, meta, threadKey, replyTs, threadOpts, isDM, runKey, files, authorIsAdmin,
      syntheticFork: Boolean(syntheticFork), sudo: Boolean(sudo), prompt,
      pipeline: { processMessageEvent, stopRunsInChannel, threadLane },
    });
    if (command.outcome === "handled") return;
    prompt = command.prompt;
    const { compactPassthrough } = command;
    // The runtime this message selects for its thread: the busy-thread dedupe, the model and
    // effort shortcuts, a harness-switch card's choice, the claude/codex directive, `ask #channel`
    // and /clean (src/slack/turn/runtime-selection.ts).
    const selection = await selectRuntime({
      client, event, options, entry, meta, threadKey, threadOpts, runKey, files,
      syntheticFork: Boolean(syntheticFork), compactPassthrough, prompt, authorIsAdmin,
    });
    if (selection.refused) return;
    prompt = selection.text;
    const { threadClean, engineSwitched, shortcutRuntimeOverrides } = selection;

    const turn = {
      client, event, entry, meta, threadKey, replyTs, threadOpts, runKey, codeChannel, isDM,
      prompt, files, slackTables, compactPassthrough, threadClean, engineSwitched,
      shortcutRuntimeOverrides, activityParticipantId, contextCurrentTs, options,
      privateAccess: choice.privateAccess, messageTimeMs: slackMessageTime(event.edited?.ts || event.event_ts || event.ts),
    };
    return processTurn({
      facts: { channelId: event.channel, authorId: event.user, slug: entry.slug, sessionKey: threadKey, taskKind: "interactive" },
      // Attachments are downloaded before the thread queue, and the start is audited there.
      start: { when: "accepted", files: (input) => input.started },
      prepareForQueue: () => slackMessages.prepareAttachments(turn),
      withQueue: (input, start) => slackMessages.withQueue(turn, input, start),
      prepareForRun: (input, lane) => slackMessages.prepareRun(turn, input, lane),
      run: (prepared, lane, _input, resumed) => slackMessages.run(turn, prepared.runArgs, lane.handle, resumed),
      surface: (lane) => slackMessages.surface(turn, lane),
    });
  },

  prepareAttachments(turn) {
    return prepareSlackAttachments(turn);
  },

  withQueue: withSlackQueue,
  prepareRun: prepareSlackRun,

  // `resumed`: the shared lifecycle's one automatic resume after a recoverable process death
  // (gateway/turn-resume.ts) — the same run again, continuing the work or resending the message.
  async run(turn, runArgs, handle, resumed) {
    if (resumed) return runMessage(resumedTurnRequest(runArgs, resumed));
    handle.controller.signal.throwIfAborted();
    if (isForceStopping()) throw new Error("Gateway stopping");
    return runMessage(runArgs);
  },

  surface: slackReplySurface,
};
