// Wiring: credentials → Bot Framework API + webhook handler + connector, as one startable unit.
//
// Note the asymmetry with Google Chat: there is nothing to "start" on the inbound side. Teams pushes
// to us, so the transport's job is to hold a verified handler that the Express app can route to and
// to prove the outbound credentials work before reporting itself connected.
import { pendingActivityReader } from "../pending-activity.ts";
import { notifyThreadChanged } from "../../gateway/thread-changes.js";
import { markAgentPresent, markAgentPresentInGroup, markAgentRemoved } from "../../gateway/conversation-presence.ts";
import { isStopActiveCommand } from "../stop-active-command.ts";
import { createTeamsFileResolver } from "./files.js";
import { createTeamsHistory } from "./history.js";
import { createTeamsSenderNames, teamsHydrationScope } from "./thread-hydration.ts";
import { createHash, randomUUID } from "node:crypto";
import { forkSessionHolds } from "../fork-session-holds.ts";
import { teamsForkInbound } from "./thread-forks.ts";
import { createDurableInbox } from "../durable-inbox.js";
import { createTeamsGraphEvents } from "./graph-events.js";
import { createTeamsEventStore } from "./event-store.js";
import { normalizeGraphEvents } from "./graph-activity.js";
import { normalizeActivity, splitConversationId } from "./activity.js";
import { createTeamsAuth, GRAPH_SCOPE } from "./auth.js";
import { createTeamsApi, DEFAULT_SERVICE_URL, validateServiceUrl, isConversationId } from "./api.js";
import { createTeamsConnector } from "./connector.js";
import { createTeamsActivityDispatcher, createTeamsWebhook } from "./webhook.js";
import { activityFingerprint, createJwksCache } from "./verify.js";
import { teamsActivationFingerprint } from "../../config/chat-config/teams-reactions.ts";
import { sessionKeyForMessage } from "../reply-sessions.js";
import { attachQueuedEventControls } from "../queued-events.js";
import { fromJson, toJson } from "../../db/index.js";
import {
  cancelQueuedInboundEventsInEither, closeHeldInboundEvent, countWaitingInboundEventsInEither, deleteInboundEventsBefore,
  heldInboundEvent, holdInboundEvent, inboundEventQueued, queuedInboundEventsInEither, runningInboundEventData,
  writeRunningInboundEventData,
} from "../../gateway/inbound-event-store.ts";
import { recordPlatformThreadOutcome } from "../../gateway/platform-threads.js";
import { interruptedCard } from "./recovery-controls.js";
import { logEvent } from "../../util/logger.js";
import { postNotice } from "../notify.js";
import { classifyLifecycle, recordInstaller, recordLifecycle, refreshConversationMetadata, restoresConversation, restoresTeam, retiresSubscriptions, retiresTeam, teamReferences } from "./membership.ts";
import { sendWelcome, wantsWelcome } from "./onboarding.ts";
import { CONTROL_COMMAND } from "../../gateway/command-names.ts";
import { createMeetingTranscripts, createTeamsGraphNotificationRouter } from "./meeting-transcripts.ts";
import { createGraphClient } from "./graph-request.ts";
import { readMeetingTranscriptSettings } from "../../config/chat-config/teams-meeting-transcripts.ts";
import { teamsServiceUrl } from "./service-routing.js";
import { makeInbound } from "../inbound.js";
import { parseConversationId } from "../ids.js";
import { formatOutboundFor } from "../registry.js";
import { getChannelEntry, getChannelMeta, getUser, isAdmin, isApproved } from "../../config/store.js";
import { isAuthorized } from "../../gateway/modes.js";

// The bot's own identity in an activity: Bot Framework prefixes the app id with the "28:" channel
// marker. Mention entities and the bot half of a new 1:1 conversation both use this form.
export const botIdFor = (appId) => (appId ? `28:${appId}` : "");

// What a Teams connection without a tenant ID accepts, in the words the status line and the
// connect log both use. With a tenant ID saved the webhook refuses every other organization.
export const TEAMS_ANY_TENANT_NOTE = "activities are accepted from any Microsoft 365 organization, because no tenant ID is saved — save the tenant ID to accept only your own";

export async function startTeams({
  appId,
  appPassword,
  tenantId = "",
  serviceUrl = DEFAULT_SERVICE_URL,
  allMessageEvents = false,
  meetingTranscripts = null,
  getMeetingTranscriptSettings = null,
  getActivationReactions = () => undefined,
  getActivationVersion = () => '',
  publicUrl = "",
  filesEnabled = false,
  fileDriveIds = [],
  capabilities,
  onMessage,
  onInvoke = null,
  onStop = null,
  log = console,
  deps = {},
} = {}) {
  if (typeof onMessage !== "function") throw new TypeError("startTeams requires an onMessage handler");
  const auth = deps.auth || createTeamsAuth({ clientId: appId, clientSecret: appPassword, tenantId });
  // Same reason as the Chat side: fail at connect time with Entra's own error text rather than at
  // the first reply, hours later, in a channel.
  await auth.token();

  const api = deps.api || createTeamsApi({ auth, serviceUrl });
  const botId = botIdFor(appId);
  // Meeting transcript settings are read live; their stored subscriptions are needed both by the
  // transcript service and by the message-event reconcile (which must not call them orphans).
  const readMeetingSettings = typeof getMeetingTranscriptSettings === "function"
    ? () => readMeetingTranscriptSettings(getMeetingTranscriptSettings())
    : () => readMeetingTranscriptSettings(meetingTranscripts);
  const meetingStore = deps.meetingStore || createTeamsEventStore({ appId: `meeting-transcripts:${appId}` });
  const meetingsWanted = Boolean(publicUrl && tenantId && (readMeetingSettings().enabled || meetingStore.list().length));
  // One Graph token cache for every Graph consumer of this bot (files, events, history, transcripts).
  const graphAuth = filesEnabled === true || allMessageEvents === true || meetingsWanted
    ? deps.graphAuth || createTeamsAuth({ clientId: appId, clientSecret: appPassword, tenantId, scope: GRAPH_SCOPE }) : null;
  const resolveFile = filesEnabled === true ? createTeamsFileResolver({
    auth: graphAuth,
    allowedDriveIds: fileDriveIds,
  }) : null;
  const connector = deps.connector || createTeamsConnector({ auth, capabilities, api, apiForServiceUrl: deps.apiForServiceUrl, botId, tenantId, serviceUrl, log });
  connector.deliveryIdentity = appId ? JSON.stringify([appId, tenantId || ""]) : "";
  const jwks = deps.jwks || createJwksCache();
  let graph = null;
  let eventStore = null;
  let inbox = null;
  let notificationInbox = null;
  let dispatchInbox = null;
  let graphControlInbox = null;
  let noticeInbox = null;
  const graphEventsEnabled = allMessageEvents === true;
  const sourceHolds = forkSessionHolds(() => { botInbox.wake?.(); dispatchInbox?.wake?.(); });
  connector.holdSession = sourceHolds.acquire;
  const queueKey = inbound => JSON.stringify([inbound.conversationId, sessionKeyForMessage(inbound)]);
  const botNamespace = `msteams-bot:${appId}`;
  const graphNamespace = `msteams-graph-dispatch:${appId}`;
  function queuePosition(conversationId) {
    return countWaitingInboundEventsInEither(botNamespace, graphNamespace, conversationId);
  }
  function pendingRows(conversationId, sessionKey) {
    return queuedInboundEventsInEither(botNamespace, graphNamespace, JSON.stringify([conversationId, sessionKey]));
  }
  const pendingAuthor = row => {
    const payload = fromJson(row.data, {});
    return payload.activity?.from?.id || payload.inbound?.userId || "";
  };
  const pendingInbound = row => {
    const payload = fromJson(row.data, {});
    return payload.inbound || normalizeActivity(payload.activity, { botId, activationReactions: getActivationReactions() });
  };
  connector.pendingForActivity = pendingActivityReader([botNamespace, graphNamespace], pendingInbound);
  connector.pendingForSession = async ({ conversationId, sessionKey, isEligible = async () => true }) => {
    const rows = pendingRows(conversationId, sessionKey);
    const eligible = [];
    for (const row of rows) if (await isEligible(pendingInbound(row))) eligible.push(row);
    return { count: eligible.length, authors: [...new Set(eligible.map(pendingAuthor))] };
  };
  // `/stop`, `/cancel`, `/clear` and 🛑 drop every queued request of the session, whoever sent it:
  // the caller already admitted the person to the conversation (Slack's stop rule).
  connector.cancelPendingForSession = async ({ conversationId, sessionKey }) => {
    // One immediate transaction reads the session's queued rows and closes them (inbound-event-store.ts).
    const { rows, cancelled } = cancelQueuedInboundEventsInEither(botNamespace, graphNamespace, JSON.stringify([conversationId, sessionKey]));
    for (const row of rows) {
      const fork = fromJson(row.data, {}).fork;
      if (fork) connector.settleFork?.(fork.id);
    }
    if (cancelled) notifyThreadChanged({ channelId: conversationId, threadTs: sessionKey });
    return { allowed: true, cancelled };
  };
  // A queued message's own controls (the Steer / Cancel card) name it by its lane and durable id.
  // The lane is a closed word mapped to THIS bot's namespaces, so card data can never point at
  // another bot's or another transport's rows.
  const queueKind = namespace => namespace === graphNamespace ? "graph" : "bot";
  attachQueuedEventControls(connector, { namespaces: { bot: botNamespace, graph: graphNamespace }, authorOf: pendingAuthor });
  // ── Interrupted work ────────────────────────────────────────────────────────────────────────
  // A running turn remembers its visible "working" message on its own durable row, so after a
  // restart the interruption notice replaces that message instead of leaving it spinning beside a
  // second one. The notice offers "Run again": an explicit choice of the person who asked. It is
  // what remains once the intake's one automatic re-run of an interrupted turn is spent or does
  // not apply (the outcome of the interrupted run is unknown). The choice is a held row in
  // its own namespace holding the original request; the card names only that row.
  const retryNamespace = `msteams-retry:${appId}`;
  // Slack's wording for a turn interrupted again during its re-run (gateway/active-runs.js).
  const RERUN_GAVE_UP_TEXT = "⚠️ I was interrupted repeatedly while working on your last message and have stopped retrying — please resend it (or `continue`) when you're ready.";
  const RETRY_TTL_MS = 24 * 60 * 60 * 1000;
  deleteInboundEventsBefore(retryNamespace, Date.now() - 7 * RETRY_TTL_MS);
  const recordWorking = (namespace, eventId, placeholder) => {
    if (!placeholder?.messageId || !eventId) return;
    const row = runningInboundEventData(namespace, eventId);
    if (!row) return;
    const data = fromJson(row.data, {});
    data.working = { conversationId: String(placeholder.conversationId || ""), messageId: String(placeholder.messageId) };
    writeRunningInboundEventData(namespace, eventId, toJson(data));
  };
  // `turn` (harnessTurn below) adds what the harness-switch card needs to a turn a person sent.
  // `interrupted`: the working message a restart left behind on this row, which the re-run's
  // notice replaces (conversation-turn.ts).
  const withWorking = (namespace, eventId, turn = null, interrupted = null) => (message, context = {}) =>
    onMessage(message, { ...context, ...turn, onWorking: placeholder => recordWorking(namespace, eventId, placeholder),
      ...(interrupted?.messageId ? { interruptedWorking: interrupted } : {}) });
  // ── "Ask before switching harness" (../harness-switch-choice.ts) ─────────────────────────────
  // Every turn a person sent carries its own durable payload as `replay`. A waiting card keeps it,
  // and an accepted click re-accepts it here as a NEW durable event (`harness:<choice id>`) with
  // the chosen harness beside it — so the re-run rebuilds its attachment downloads from the
  // original activity, takes its place in the session queue, and follows the restart rule like any
  // turn: the event keeps `harnessRun` on its own row, so the intake's one re-run after a restart
  // (durable-inbox.js) carries the chosen harness, and so does Run again once that is spent. Only
  // daemon code writes `harnessRun`.
  // A submitted question form (`questionRun`, below) rides the same way: its marker stays on the
  // payload, so a re-run after a restart is still that form's answers.
  const harnessTurn = (lane, { working: _working, retryId: _retryId, harnessRun = null, ...payload }) =>
    ({ replay: { lane, payload }, ...(harnessRun?.choice ? { harnessChoice: harnessRun.choice } : {}),
      ...(payload.questionRun?.id ? { questionAnswer: { id: payload.questionRun.id } } : {}) });
  connector.rerunTurn = ({ choiceId, replay, choice }) => {
    const payload = replay?.payload;
    const target = replay?.lane === "graph" ? dispatchInbox : replay?.lane === "bot" ? botInbox : null;
    const inbound = replay?.lane === "graph" || payload?.inbound ? payload?.inbound : normalizeActivity(payload?.activity, { botId, activationReactions: getActivationReactions() });
    if (!target || !inbound || !choiceId) throw new Error("The waiting Teams message can no longer be run again.");
    return target.accept({ id: `harness:${choiceId}`, conversationId: queueKey(inbound), payload: { ...payload, harnessRun: { id: choiceId, choice } } });
  };
  async function noticeInterrupted({ lane, payload, inbound, text }) {
    const { working = null, ...original } = payload || {};
    const sessionKey = sessionKeyForMessage(inbound);
    try { recordPlatformThreadOutcome(inbound.conversationId, sessionKey, { status: "error" }); } catch { /* Activity is best-effort */ }
    let retryId = "";
    if (typeof connector.postCard === "function" && inbound.userId) {
      retryId = randomUUID();
      holdInboundEvent(retryNamespace, retryId, JSON.stringify([inbound.conversationId, sessionKey]), Date.now(),
        toJson({ lane, payload: original, authorId: inbound.userId, conversationId: inbound.conversationId }));
    }
    const card = retryId ? interruptedCard(text, retryId) : null;
    if (card && working?.messageId) {
      try {
        await connector.updateCard({ conversationId: working.conversationId || inbound.rawConversationId, messageId: working.messageId, card, text });
        return;
      } catch { /* the working message may be gone: post the notice instead */ }
    }
    if (card) {
      try { await connector.postCard({ conversationId: inbound.rawConversationId, threadKey: inbound.threadKey, card, text }); return; }
      catch { /* fall back to the plain notice below */ }
    }
    if (working?.messageId && typeof connector.edit === "function") {
      try { await connector.edit({ conversationId: working.conversationId || inbound.rawConversationId, messageId: working.messageId, text }); return; }
      catch { /* post it instead */ }
    }
    await connector.post({ conversationId: inbound.rawConversationId, threadKey: inbound.threadKey, text });
  }
  // The person who asked chooses to run the interrupted request again. Their current access is
  // checked again when it runs, like any message.
  connector.retryInterrupted = ({ id, actorId, conversationId }) => {
    const row = typeof id === "string" && /^[0-9a-f-]{36}$/.test(id)
      ? heldInboundEvent(retryNamespace, id) : null;
    if (!row) return { ok: false, reason: "gone" };
    const held = fromJson(row.data, {});
    if (held.conversationId !== conversationId) return { ok: false, reason: "conversation" };
    if (!actorId || held.authorId !== actorId) return { ok: false, reason: "owner" };
    const claimed = closeHeldInboundEvent(retryNamespace, id);
    if (claimed !== 1) return { ok: false, reason: "gone" };
    if (Date.now() - row.created_ms > RETRY_TTL_MS) return { ok: false, reason: "expired" };
    const target = held.lane === "graph" ? dispatchInbox : botInbox;
    const inbound = held.lane === "graph" || held.payload?.inbound ? held.payload?.inbound : normalizeActivity(held.payload?.activity, { botId, activationReactions: getActivationReactions() });
    if (!target || !inbound) return { ok: false, reason: "gone" };
    const accepted = target.accept({ id: `retry:${id}`, conversationId: queueKey(inbound), payload: { ...held.payload, retryId: id } });
    return accepted?.accepted ? { ok: true } : { ok: false, reason: "gone" };
  };
  if (graphEventsEnabled) {
    if (!publicUrl || !tenantId) throw new Error("Teams all-message events require Public URL and tenant ID");
    const normalizer = deps.normalizeGraphEvents || normalizeGraphEvents;
    eventStore = deps.eventStore || createTeamsEventStore({ appId });
    // History reads ride the same Graph permissions and per-conversation subscription record as
    // these events; without them `conversation_history` is not offered on Teams at all, and a
    // fresh session is not shown the thread's earlier messages (thread-hydration.ts).
    const senderNames = createTeamsSenderNames({ getUser,
      listMembers: async conversationId => (typeof connector.api?.listMembers === "function" ? connector.api.listMembers(conversationId) : []) });
    const history = createTeamsHistory({ auth: graphAuth, store: eventStore, resolveFile, senderNames, fetchImpl: deps.graphFetch || fetch, appId });
    connector.readHistory = history.readHistory;
    connector.hydrationScope = teamsHydrationScope;
    if (resolveFile) connector.historyFile = history.historyFile;
    const activeSubscription = async row => (await eventStore.list()).some(current =>
      current.conversationId === row.conversationId && current.startedAt === row.startedAt);
    const graphDispatchOptions = {
      conversationKey: ({ inbound }) => queueKey(inbound),
      handle: async payload => {
        const { inbound, serviceUrl: sourceUrl, subscription, retryId = "", harnessRun = null, working = null } = payload;
        connector.queuedEventStarted?.({ kind: "graph", eventId: inbound?.raw?.eventId || "" });
        if (!await activeSubscription(subscription)) return;
        if (inbound.reactionAction === 'engage') {
          const current = (await eventStore.list()).find(row => row.conversationId === subscription.conversationId);
          if (subscription.activationReactionsFingerprint === undefined
            || subscription.activationReactionsFingerprint !== teamsActivationFingerprint(getActivationReactions())
            || subscription.activationReactionsVersion !== getActivationVersion()
            || current?.activationReactionsVersion !== subscription.activationReactionsVersion
            || current?.activationReactionsFingerprint !== subscription.activationReactionsFingerprint
            || current?.activationReactionsStartedAt !== subscription.activationReactionsStartedAt) return;
        }
        if (resolveFile) inbound.attachments = (inbound.attachments || []).map(file => ({ ...file, download: file.reference ? resolveFile(file.reference) : null }));
        await withWorking(graphNamespace, retryId ? `retry:${retryId}` : harnessRun ? `harness:${harnessRun.id}` : inbound?.raw?.eventId || "", harnessTurn("graph", payload), working)(inbound, { serviceUrl: sourceUrl });
      },
      interrupted: async (payload, { rerunAttempted = false } = {}) => {
        const { inbound, serviceUrl: sourceUrl } = payload;
        if (sourceUrl) connector.rememberServiceUrl?.(inbound.rawConversationId || inbound.conversationId, sourceUrl);
        await noticeInterrupted({ lane: "graph", payload, inbound: { ...inbound, rawConversationId: inbound.rawConversationId || inbound.conversationId },
          text: rerunAttempted ? RERUN_GAVE_UP_TEXT
            : "A Teams edit or reaction request was interrupted before its outcome could be confirmed. Check the conversation before retrying; it was not run again automatically." });
      },
      log,
    };
    dispatchInbox = deps.graphDispatchInbox || (deps.createInbox || createDurableInbox)({
      ...graphDispatchOptions, namespace: graphNamespace, isReady: sourceHolds.isReady, rerunInterrupted: () => true,
      queuedNamespace: ({ inbound }) => ["stop", "ack", "reopen"].includes(inbound?.reactionAction) ? `msteams-graph-controls:${appId}` : null,
    });
    graphControlInbox = deps.graphControlInbox || (deps.createInbox || createDurableInbox)({
      ...graphDispatchOptions, namespace: `msteams-graph-controls:${appId}`, concurrencyGroup: "platform-controls",
    });
    inbox = deps.graphInbox || (deps.createInbox || createDurableInbox)({
      namespace: `msteams-graph:${appId}`,
      concurrencyGroup: "platform-events",
      handle: async ({ message, row }) => {
        if (!await activeSubscription(row)) return;
        // Settings may have changed while a snapshot waited in the durable queue.
        row = await graph.refresh(row);
        if (!row) return;
        const nativeId = row.context.conversation.id;
        const rosterApi = deps.apiForServiceUrl?.(row.context.serviceUrl) || createTeamsApi({ auth, serviceUrl: row.context.serviceUrl });
        let roster;
        const resolveMember = async aadId => {
          roster ||= await rosterApi.listMembers(nativeId);
          return roster.find(member => member.aadObjectId === aadId) || null;
        };
        for (const inbound of await normalizer(message, row, { botId, resolveMember, activationReactions: getActivationReactions(), activationVersion: getActivationVersion() })) {
          if (!inbound.raw?.eventId) throw new Error("Teams Graph event requires stable identity");
          const selectedInbox = ["stop", "ack", "reopen"].includes(inbound.reactionAction) ? graphControlInbox : dispatchInbox;
          const conversationId = queueKey(inbound);
          const position = selectedInbox === dispatchInbox ? queuePosition(conversationId) : 0;
          const accepted = selectedInbox.accept({ id: inbound.raw.eventId, conversationId,
            payload: { inbound, serviceUrl: row.context.serviceUrl, subscription: { conversationId: row.conversationId, startedAt: row.startedAt,
              activationReactionsFingerprint: row.activationReactionsFingerprint, activationReactionsVersion: row.activationReactionsVersion, activationReactionsStartedAt: row.activationReactionsStartedAt } } });
          if (position && accepted?.accepted) {
            try { noticeInbox.accept({ id: `graph:${inbound.raw.eventId}`, conversationId,
              payload: { inbound, namespace: graphNamespace, eventId: inbound.raw.eventId, serviceUrl: row.context.serviceUrl, position } }); }
            catch (error) { log.warn?.(`[msteams] queue notice could not be accepted: ${error?.message || error}`); }
          }
        }
      },
      interrupted: async ({ row }) => {
        await connector.post({ conversationId: row.conversationId,
          text: "A Teams edit or reaction request was interrupted before its outcome could be confirmed. Check the conversation before retrying; it was not run again automatically." });
      },
      log,
    });
    notificationInbox = deps.graphNotificationInbox || (deps.createInbox || createDurableInbox)({
      namespace: `msteams-graph-notifications:${appId}`,
      concurrencyGroup: "platform-events",
      handle: async ({ accepted }) => graph.processNotifications(accepted),
      // Only reads and durable downstream accepts have happened. Retrying these is safe;
      // snapshot/event identities prevent repeating already accepted engine work.
      interrupted: async ({ accepted }) => graph.processNotifications(accepted),
      log,
    });
    graph = (deps.createGraphEvents || createTeamsGraphEvents)({
      auth: graphAuth, appId, notificationUrl: `${publicUrl.replace(/\/$/, "")}/api/teams/notifications`, tenantId,
      store: eventStore, getActivationReactions, getActivationVersion,
      // Transcript subscriptions share the app and callback; they are ours, not orphans.
      isKnownRemote: sub => meetingStore.list().some(row => sub?.id && (row.subscriptionId === sub.id || row.retiredSubscriptionId === sub.id)),
      enqueueNotifications: async accepted => {
        for (const envelope of accepted) {
          notificationInbox.accept({ id: randomUUID(), conversationId: envelope.row.conversationId,
            payload: { accepted: [envelope] } });
        }
      },
      observe: deps.observeGraph || logEvent,
      log: (message, detail) => log.warn?.(`[msteams] ${message} ${JSON.stringify(detail)}`),
      onMessage: async (message, row) => {
        const id = createHash("sha256").update(JSON.stringify([row.conversationId, message.id, message.etag, message.lastModifiedDateTime, message])).digest("hex");
        inbox.accept({ id, conversationId: row.conversationId, payload: { message, row } });
      },
    });
    dispatchInbox.start();
    graphControlInbox.start();
    inbox.start();
    notificationInbox.start();
    graph.start();
  }
  // Membership and installation events (verified and durably de-duplicated like every activity):
  // refresh a known conversation's safe metadata, record the event and the installer, and send
  // the one personal-scope welcome. Never grants access. Failures are logged, never retried as a
  // turn: the event has no request to run again.
  async function onLifecycle(activity, event, trustedService) {
    try {
      let slug = "";
      try {
        slug = (await refreshConversationMetadata(activity, event, {
          resolveName: view => connector.conversationName?.({ kind: "channel", raw: { activity: view }, rawConversationId: event.targetId, conversationName: "" }) || "",
        })).slug;
      } catch (error) { log.warn?.(`[msteams] conversation metadata refresh failed: ${error?.message || error}`); }
      await recordInstaller(event);
      await (deps.recordLifecycle || recordLifecycle)(event, slug);
      // The agent's presence, recorded as Slack records its own (gateway/conversation-presence.ts):
      // a conversation the bot can no longer post in is marked archived, and restored when the
      // bot is back. Known conversations only; nothing is registered here.
      // A team-wide removal archives every channel of the team under the team's references, so
      // that the ONE event Teams sends when the bot is back (added, installed, the team
      // unarchived or restored) restores them all: by then the Graph subscriptions that named
      // each channel's team are gone. A restored channel restores only itself.
      const mark = { detail: event.kind, platform: "msteams" };
      if (retiresSubscriptions(event)) {
        const left = await conversationsLeft(activity, event);
        for (const conversationId of left.conversations) await markAgentRemoved(conversationId, { ...mark, groups: left.groups, at: activity.timestamp });
      } else if (restoresConversation(event)) {
        await markAgentPresent(event.conversationId, mark);
        if (restoresTeam(event)) await markAgentPresentInGroup(teamReferences(activity.channelData?.team), mark);
      }
      if (trustedService && wantsWelcome(event)) {
        const outcome = await (deps.sendWelcome || sendWelcome)(event, { appId, post: message => postNotice(connector, message) });
        if (outcome === "failed") log.warn?.("[msteams] welcome message could not be delivered; the next install event retries");
      }
    } catch (error) { log.warn?.(`[msteams] membership event handling failed: ${error?.message || error}`); }
  }
  // The conversations a removal event takes the bot out of. A deleted channel is only itself;
  // losing the bot is the conversation the event arrived in and, for a team, every channel of
  // that team the gateway can name: Teams reports a team-wide removal once, in the team's own
  // conversation, and the only place a channel's team is recorded is its Graph subscription.
  // `groups` are the team's references for a team-wide removal (none for a deleted channel, a
  // group chat or a personal chat): the event's own and those of the saved rows that matched, so
  // either form of the team's identity finds the archive again.
  async function conversationsLeft(activity, event) {
    const affected = new Set([event.conversationId]);
    const removedTeam = activity.channelData?.team || {};
    const groups = new Set(retiresTeam(event) ? teamReferences(removedTeam) : []);
    if (eventStore && retiresTeam(event) && (removedTeam.id || removedTeam.aadGroupId)) {
      for (const row of await eventStore.list()) {
        const savedTeam = row.context?.channelData?.team;
        if (savedTeam && (removedTeam.id && savedTeam.id === removedTeam.id
          || removedTeam.aadGroupId && savedTeam.aadGroupId === removedTeam.aadGroupId)) {
          affected.add(row.conversationId);
          for (const reference of teamReferences(savedTeam)) groups.add(reference);
        }
      }
    }
    return { conversations: affected, groups: [...groups] };
  }
  async function onActivity(activity) {
    const trustedService = validateServiceUrl(activity.serviceUrl);
    const nativeId = splitConversationId(activity.conversation?.id).conversationId;
    if (trustedService && isConversationId(nativeId)) connector.rememberServiceUrl?.(nativeId, trustedService);
    const lifecycle = classifyLifecycle(activity, botId);
    if (lifecycle) await onLifecycle(activity, lifecycle, trustedService);
    if (!graph || !["message", "messageUpdate", "conversationUpdate", "installationUpdate"].includes(activity?.type)) return;
    const activityTenant = activity.channelData?.tenant?.id || activity.conversation?.tenantId;
    if (!nativeId || !isConversationId(nativeId) || !trustedService || activityTenant !== tenantId) return;
    if (retiresSubscriptions(lifecycle)) {
      // A deleted channel retires only its own subscription; losing the bot retires the
      // conversation it arrived in and, for a team, every channel of that team.
      for (const conversationId of (await conversationsLeft(activity, lifecycle)).conversations) await graph.remove(conversationId);
      return;
    }
    const kind = activity.conversation?.conversationType;
    let resource;
    let teamGuid = "";
    if (kind === "channel") {
      let team = activity.channelData?.team?.aadGroupId;
      if (!team && activity.channelData?.team?.id) {
        try {
          const rosterApi = deps.apiForServiceUrl?.(trustedService) || createTeamsApi({ auth, serviceUrl: trustedService });
          const info = await rosterApi.teamInfo(activity.channelData.team.id);
          team = info?.aadGroupId || info?.groupId;
        } catch { log.warn?.("[msteams] team identity unavailable for Graph event subscription"); return; }
      }
      const channel = activity.channelData?.channel?.id || nativeId;
      if (!team || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(team) || !isConversationId(channel)) return;
      teamGuid = team;
      resource = `/teams/${encodeURIComponent(team)}/channels/${encodeURIComponent(channel)}/messages`;
    } else if (kind === "groupChat" || kind === "groupchat") {
      resource = `/chats/${encodeURIComponent(nativeId)}/messages`;
    } else return;
    const row = {
      conversationId: `teams:${nativeId}`, resource,
      context: { conversation: { id: nativeId, conversationType: kind, name: activity.conversation?.name || "" },
        serviceUrl: trustedService, recipient: { id: botId },
        channelData: { tenant: { id: tenantId },
          ...(kind === "channel" ? { team: { ...(activity.channelData?.team?.name ? { name: activity.channelData.team.name } : {}), aadGroupId: teamGuid, ...(activity.channelData?.team?.id ? { id: activity.channelData.team.id } : {}) }, channel: { id: activity.channelData?.channel?.id || nativeId, ...(activity.channelData?.channel?.name ? { name: activity.channelData.channel.name } : {}) } } : {}) } },
    };
    // Subscription errors are retried by Graph maintenance and never block a normal bot turn.
    void graph.ensure(row).catch(() => log.warn?.("[msteams] could not register conversation event subscription"));
  }
  const botInboxOptions = namespace => ({
    // The row's id is the activity's fingerprint, except a "Run again" replay's own id; either way
    // the dispatcher learns it from the row it is running (`eventId`, set below).
    handle: async payload => {
      // Only the daemon's enqueue below can set fork beside inbound. Webhook payloads wrap
      // the verified activity under a separate key, even when a wire activity has extra fields.
      if (payload.fork) {
        const eventId = payload.retryId ? `retry:${payload.retryId}` : `fork:${payload.fork.id}`;
        return withWorking(namespace, eventId)(payload.inbound, { fork: payload.fork });
      }
      const eventId = payload.retryId ? `retry:${payload.retryId}` : payload.harnessRun ? `harness:${payload.harnessRun.id}`
        : payload.inbound ? payload.eventId : activityFingerprint(payload.activity);
      connector.queuedEventStarted?.({ kind: "bot", eventId });
      const turn = harnessTurn("bot", payload);
      // A message action's request (message-actions.ts) is accepted already normalized: its
      // verified invoke is not a message activity, and it never carries attachments.
      if (payload.inbound) return withWorking(namespace, eventId, turn, payload.working)(payload.inbound, { serviceUrl: payload.serviceUrl });
      return createTeamsActivityDispatcher({ botId, onMessage: withWorking(namespace, eventId, turn, payload.working), resolveFile, onActivity, graphEventsEnabled, getActivationReactions })(payload);
    },
    interrupted: async (payload, { rerunAttempted = false } = {}) => {
      const message = payload.inbound || normalizeActivity(payload.activity, { botId, activationReactions: getActivationReactions() });
      if (!message) return;
      // A turn a restart interrupted is re-run once by the intake itself (durable-inbox.js) and
      // never reaches this notice the first time. What does: a handler that failed while the
      // daemon stayed up, a command or a fork's opening request cut short, and a turn interrupted
      // again during its one re-run. Each may leave unknown external effects, so the original
      // verified conversation is told and the person decides ("Run again").
      if (payload.serviceUrl) connector.rememberServiceUrl?.(message.rawConversationId, payload.serviceUrl);
      await noticeInterrupted({ lane: "bot", payload, inbound: message,
        text: rerunAttempted ? RERUN_GAVE_UP_TEXT
          : "This Teams request was interrupted before its outcome could be confirmed. External actions may already have happened. Inspect the task before retrying; it was not run again automatically." });
    },
    log,
  });
  const botInbox = deps.botInbox || (deps.createInbox || createDurableInbox)({
    ...botInboxOptions(botNamespace), namespace: botNamespace, isReady: sourceHolds.isReady,
    // A fork's opening request copies another session; it is reported, not repeated.
    rerunInterrupted: payload => !payload.fork,
  });
  connector.startForkTurn = turn => {
    const inbound = teamsForkInbound(turn);
    const accepted = botInbox.accept({ id: `fork:${turn.fork.id}`, conversationId: queueKey(inbound), payload: { inbound, fork: turn.fork } });
    if (!accepted?.accepted) throw new Error("The Teams fork opening request could not be queued.");
  };
  const controlInbox = deps.botControlInbox || (deps.createInbox || createDurableInbox)({
    ...botInboxOptions(`msteams-bot-controls:${appId}`), namespace: `msteams-bot-controls:${appId}`, concurrencyGroup: "platform-controls",
  });
  noticeInbox = deps.botNoticeInbox || (deps.createInbox || createDurableInbox)({
    namespace: `msteams-bot-queue-notices:${appId}`, concurrencyGroup: "platform-events",
    handle: async payload => {
      const isQueued = () => inboundEventQueued(payload.namespace || botNamespace, payload.eventId || activityFingerprint(payload.activity));
      if (!isQueued()) return;
      const queuedEvent = { kind: queueKind(payload.namespace || botNamespace), eventId: payload.eventId || activityFingerprint(payload.activity) };
      if (payload.inbound) {
        await onMessage(payload.inbound, { serviceUrl: payload.serviceUrl, queuedNoticeOnly: true, position: payload.position, isQueued, queuedEvent });
        return;
      }
      const dispatch = createTeamsActivityDispatcher({ botId, resolveFile, graphEventsEnabled, getActivationReactions,
        onMessage: (message, context) => onMessage(message, { ...context, queuedNoticeOnly: true, position: payload.position, isQueued, queuedEvent }),
      });
      await dispatch(payload);
    },
    // A queue notice has no engine effects; if interrupted, omit an obsolete position report.
    log,
  });
  if (!tenantId) log.warn?.(`[msteams] ${TEAMS_ANY_TENANT_NOTE} (docs/PLATFORMS.md, Microsoft Teams → Notes and limits).`);
  const handler = createTeamsWebhook({ appId, botId, tenantId, onMessage, onInvoke, resolveFile, onActivity, graphEventsEnabled, jwks, log, getActivationReactions,
    acceptActivity: ({ activity, serviceUrl: sourceUrl }) => {
      const inbound = normalizeActivity(activity, { botId, activationReactions: getActivationReactions() });
      const isControl = inbound && (inbound.trigger === "reaction" ? ["stop", "ack", "reopen"].includes(inbound.reactionAction)
        : isStopActiveCommand(inbound.text) || CONTROL_COMMAND.test(inbound.text));
      const selectedInbox = isControl ? controlInbox : botInbox;
      const conversationId = inbound ? queueKey(inbound)
        : splitConversationId(activity.conversation.id).conversationId;
      const position = !isControl && inbound ? queuePosition(conversationId) : 0;
      const accepted = selectedInbox.accept({ id: activityFingerprint(activity), conversationId,
        payload: { activity, serviceUrl: sourceUrl } });
      if (position && accepted?.accepted) {
        try { noticeInbox.accept({ id: activityFingerprint(activity), conversationId, payload: { activity, serviceUrl: sourceUrl, position } }); }
        catch (error) { log.warn?.(`[msteams] queue notice could not be accepted: ${error?.message || error}`); }
      }
      return accepted;
    },
  });
  // A message action ("Ask ChannelGate" on a selected message) becomes an ordinary request of the
  // person who invoked it, queued in the same durable lane as their typed messages. The row id is
  // derived from the verified invoke, so a retried invoke cannot queue the request twice.
  connector.enqueueMessageAction = ({ id, inbound, serviceUrl: sourceUrl = "" }) => {
    if (!id || !inbound?.conversationId || inbound.platform !== "msteams") throw new Error("Incomplete message action request");
    const eventId = `action:${id}`;
    const conversationId = queueKey(inbound);
    const position = queuePosition(conversationId);
    const accepted = botInbox.accept({ id: eventId, conversationId, payload: { inbound, eventId, serviceUrl: sourceUrl } });
    if (position && accepted?.accepted) {
      try { noticeInbox.accept({ id: eventId, conversationId, payload: { inbound, namespace: botNamespace, eventId, serviceUrl: sourceUrl, position } }); }
      catch (error) { log.warn?.(`[msteams] queue notice could not be accepted: ${error?.message || error}`); }
    }
    return accepted;
  };
  // ── Question forms (../question-forms.ts) ────────────────────────────────────────────────────
  // A submitted form's answers are the requester's next message in the form's session, queued in
  // the same durable lane as their typed ones. Called inside the transaction that closes the form
  // (gateway/questions.js acceptQuestionAnswers), so it is synchronous and takes the session key
  // as given instead of resolving it. Only daemon code writes `questionRun`; ingest.js runs it
  // only for a form that was submitted by this author in this session.
  connector.continueWithAnswers = ({ id, inbound, sessionKey, serviceUrl: sourceUrl = "" }) => {
    if (!id || !sessionKey || !inbound?.conversationId || inbound.platform !== "msteams") throw new Error("Incomplete question form answers");
    const eventId = `question:${id}`;
    const conversationId = JSON.stringify([inbound.conversationId, sessionKey]);
    const position = queuePosition(conversationId);
    const accepted = botInbox.accept({ id: eventId, conversationId, payload: { inbound, eventId, serviceUrl: sourceUrl, questionRun: { id } } });
    if (position && accepted?.accepted) {
      try { noticeInbox.accept({ id: eventId, conversationId, payload: { inbound, namespace: botNamespace, eventId, serviceUrl: sourceUrl, position } }); }
      catch (error) { log.warn?.(`[msteams] queue notice could not be accepted: ${error?.message || error}`); }
    }
    return accepted;
  };
  botInbox.start();
  controlInbox.start();
  noticeInbox.start();

  // ── Meeting transcript summaries ─────────────────────────────────────────────────────────────
  // Wired at connect when the setting is on, or when subscriptions from an earlier connection are
  // still stored (so turning it off removes them). After that the setting is re-read live on every
  // maintenance pass and every job; turning it ON takes effect at the next Teams connect.
  let meetings = null;
  let meetingInbox = null;
  if (meetingsWanted) {
    const meetingNamespace = `msteams-meeting-transcripts:${appId}`;
    meetings = (deps.createMeetingTranscripts || createMeetingTranscripts)({
      // The shared Graph client: Retry-After on 429/503, one token refresh on 401, Graph only.
      graphFetch: deps.meetingGraphFetch || createGraphClient({ auth: graphAuth, fetchImpl: deps.graphFetch || fetch, timeoutMs: 30_000 }).fetch,
      token: () => graphAuth.token(),
      notificationUrl: `${publicUrl.replace(/\/$/, "")}/api/teams/notifications`, tenantId,
      store: meetingStore,
      getSettings: readMeetingSettings,
      createInbox: handlers => {
        meetingInbox = deps.meetingInbox || (deps.createInbox || createDurableInbox)({
          namespace: meetingNamespace, concurrencyGroup: "msteams-meeting-transcripts", ...handlers, log,
        });
        return meetingInbox;
      },
      directory: {
        async destination(qualifiedId) {
          const { platform, id } = parseConversationId(qualifiedId);
          if (platform !== "msteams" || !isConversationId(id)) return null;
          const entry = await getChannelEntry(qualifiedId);
          const kind = entry?.type === "channel" ? "channel" : entry?.type === "mpim" ? "group" : "";
          if (!entry || entry.platform !== "msteams" || entry.isDM || !kind) return null;
          // A remembered service URL is the proof the bot is installed and has been addressed there.
          const sourceUrl = teamsServiceUrl(botId, id);
          const meta = sourceUrl ? await getChannelMeta(entry.slug) : null;
          if (!meta) return null;
          return { conversationId: qualifiedId, rawConversationId: id, kind, name: entry.name || "", meta, serviceUrl: sourceUrl };
        },
        async members(destination) {
          const rosterApi = deps.apiForServiceUrl?.(destination.serviceUrl) || createTeamsApi({ auth, serviceUrl: destination.serviceUrl });
          return rosterApi.listMembers(destination.rawConversationId);
        },
        async authorized(destination, userId) {
          const user = await getUser(userId);
          if (!user) return { ok: false };
          const ok = isAuthorized(destination.meta, userId, false, { isAdminUser: await isAdmin(userId), isApprovedUser: await isApproved(userId) });
          return { ok, name: user.name || "" };
        },
      },
      connector,
      formatHeader: markdown => formatOutboundFor("msteams", markdown, { directory: null }).chunks?.[0]?.text || markdown,
      makeInbound,
      runTurn: (inbound, options) => onMessage(inbound, options),
      markTurn: (eventId, turn) => {
        const row = runningInboundEventData(meetingNamespace, eventId);
        if (!row) return;
        writeRunningInboundEventData(meetingNamespace, eventId, toJson({ ...fromJson(row.data, {}), turn }));
      },
      observe: deps.observeGraph || logEvent,
      log: (message, detail) => log.warn?.(`[msteams] ${message} ${JSON.stringify(detail || {})}`),
    });
    meetings.start();
  }
  const meetingStatus = () => {
    if (meetings) return meetings.status();
    const settings = readMeetingSettings();
    if (!settings.enabled) return { enabled: false, state: "disabled", reason: "disabled", organizers: [], lastOutcome: null };
    return { enabled: true, state: "error", reason: publicUrl ? "needs_tenant" : "needs_public_url",
      message: publicUrl ? "Set the Teams tenant ID: transcript subscriptions need a single-tenant app." : "Set the gateway Public URL: Graph must reach /api/teams/notifications.",
      organizers: [], lastOutcome: null };
  };

  return {
    platform: "msteams",
    connector,
    handler,
    graphHandler: meetings ? createTeamsGraphNotificationRouter({ graph, meetings }) : graph?.handle || null,
    featureStatus: () => ({ meetingTranscripts: meetingStatus() }),
    graphEventsEnabled,
    onActivity,
    botId,
    // Without a saved tenant ID the endpoint answers every Microsoft 365 organization the app is
    // installed in (a multi-tenant registration); the status says so, like the log line at connect.
    detail: tenantId ? `bot ${appId}` : `bot ${appId} — ${TEAMS_ANY_TENANT_NOTE}`,
    // Graph subscription status and on-demand reconcile, for the admin Teams doctor.
    graphSubscriptions: graph ? { status: graph.status, reconcile: graph.reconcile } : null,
    async stop() { onStop?.(); botInbox.stop(); controlInbox.stop(); noticeInbox.stop(); notificationInbox?.stop(); inbox?.stop(); dispatchInbox?.stop(); graphControlInbox?.stop(); await graph?.stop(); await meetings?.stop(); },
  };
}
