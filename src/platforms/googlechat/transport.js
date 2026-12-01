// Wiring: credentials → Chat API + Pub/Sub puller + connector, started and stopped as one unit.
import { notifyInboxThread } from "../inbox-thread-change.ts";
import { pendingActivityReader } from "../pending-activity.ts";
import { notifyThreadChanged } from "../../gateway/thread-changes.js";
import { isStopActiveCommand } from "../stop-active-command.ts";
import { createHash } from "node:crypto";
import { forkSessionHolds } from "../fork-session-holds.ts";
import { createDurableInbox } from "../durable-inbox.js";
import { createGoogleAuth, CHAT_REACTION_EVENT_SCOPES } from "./auth.js";
import { createChatApi, isSpaceName, isMessageName, isThreadName } from "./api.js";
import { createPubSubPuller } from "./pubsub.js";
import { createPersistentSeenThreads } from "./seen-threads.ts";
import { parseChatEvent, normalizeMessage, normalizeCardEvent, eventShape, messageCommandText, resolveThreadKey, GOOGLE_CHAT_CONTROL_COMMAND, GOOGLE_CHAT_QUEUED_COMMAND } from "./events.js";
import { createGoogleChatConnector } from "./connector.js";
import { sessionKeyForMessage } from "../reply-sessions.js";
import { makeInbound } from "../inbound.js";
import { attachQueuedEventControls } from "../queued-events.js";
import { GOOGLE_CHAT_QUEUE_LANE } from "./queue-controls.js";
import { getDb, fromJson, metaGet, metaSet } from "../../db/index.js";
import { getUsers } from "../../config/store.js";
import { logEvent } from "../../util/logger.js";
import { isReactionEventType, parseReactionEvent, googleChatReactionAction, reactionIsFresh, resolveReactor, SUBSCRIPTION_LIFECYCLE_PREFIX } from "./reactions.js";
import { createWorkspaceEventsClient, createReactionSubscriptions } from "./workspace-events.js";
import { isMessageUpdateEventType, parseMessageUpdateEvent, editIsFresh, mentionsApp, editedArgumentText, appUserNameFromInteraction } from "./edits.js";
import { createGoogleJwks, verifyGoogleChatRequest, GOOGLE_OIDC_CERTS_URL, CHAT_SYSTEM_JWKS_URL } from "./verify.js";
import { createGoogleChatWebhook } from "./webhook.js";
import { closeDialogResponse } from "./dialogs.ts";
import { googleChatConnection, googleChatConnectionSummary } from "./connection.ts";

export async function startGoogleChat({
  serviceAccountJson,
  // Optional over the HTTP endpoint connection (then only reaction and edit events use it).
  subscription = "",
  // "pubsub" | "http" (connection.ts). Only says what the Chat app is configured to use; both
  // intakes stay open, because a verified event is real whichever path carried it.
  connection = "",
  botUserId = "",
  // A Pub/Sub topic enables reaction controls and the edit trigger: Workspace Events subscriptions
  // publish each space's reaction and message-update events there. It must be the topic the pulled
  // `subscription` is attached to.
  reactionTopic = "",
  // The HTTP endpoint (`<publicUrl>/api/googlechat/events`) is the connection setting that carries
  // card and button clicks. `appServiceAccount` is the add-on's per-project sender; `projectNumber`
  // is the audience of a standalone app configured with the "project number" authentication
  // audience. Empty endpoint + empty project number = the endpoint answers 503 with the remedy.
  endpointUrl = "",
  appServiceAccount = "",
  projectNumber = "",
  getActivationReactions = () => ["🤖"],
  capabilities,
  onMessage,
  onCard = null,
  // Dialog events are answered synchronously (HTTP endpoint only) and never enter the durable
  // inbox: a dialog's form can carry a write-only credential.
  onDialog = null,
  onStop = null,
  onBotUserId = null,
  onFatal = null,
  log = console,
  deps = {},
} = {}) {
  if (typeof onMessage !== "function") throw new TypeError("startGoogleChat requires an onMessage handler");
  const auth = deps.auth || createGoogleAuth({ serviceAccount: serviceAccountJson });
  // Mint a token before declaring the transport connected. A bad key otherwise surfaces as a quiet
  // pull loop that never delivers anything, which is the least debuggable failure available.
  await auth.token();

  const mode = googleChatConnection({ connection, subscription });
  // The durable lanes, the learned bot id and the DM thread memory are keyed by the subscription;
  // an endpoint-only connection has none, so it gets one fixed key of its own.
  const laneKey = String(subscription || "").trim() || "http-endpoint";
  // Every wait the REST client takes is bounded (write-pacer.ts); the long ones are logged so a
  // slow answer has a visible cause. The working message stays on screen meanwhile.
  const onWait = ({ reason, ms, method, space, status }) => {
    if (reason === "retry" || ms >= 5000) log.warn?.(`[googlechat] ${reason === "retry" ? `retrying ${method} after ${status || "a network error"}` : `pacing ${method}`} in ${space || "the API"}: waiting ${Math.round(ms / 100) / 10}s`);
  };
  // DM threads we have seen — including the one each of OUR posts opens (seen-threads.ts).
  const seenThreads = createPersistentSeenThreads({ key: `googlechat_dm_threads:${laneKey}`, load: metaGet, save: metaSet, log });
  const rawApi = deps.api || createChatApi({ auth, onWait });
  const api = typeof rawApi.createMessage === "function"
    ? { ...rawApi, async createMessage(space, options) {
      const posted = await rawApi.createMessage(space, options);
      seenThreads.learnPosted(space, posted);
      return posted;
    } }
    : rawApi;
  // The app's own users/NNN id: the configured value, else the one learned earlier (kept across
  // restarts, because the edit trigger needs it exactly and membership events are rare).
  const selfKey = `googlechat_bot_user_id:${laneKey}`;
  let selfId = String(botUserId || metaGet(selfKey) || "");
  const learnSelf = (name, how) => {
    if (!/^users\/[A-Za-z0-9_-]+$/.test(String(name || "")) || name === selfId) return;
    selfId = String(name);
    try { metaSet(selfKey, selfId); } catch (error) { log.warn?.(`[googlechat] bot user id not saved: ${error?.message || error}`); }
    onBotUserId?.(selfId);
    log.info?.(`[googlechat] learned bot user id ${selfId} (${how})`);
  };
  // The admin-approved app-scope token (chat.app.messages.readonly): reaction subscriptions, the
  // reacted message, and conversation_history reads. Minted lazily on a SEPARATE auth, so an
  // unapproved scope fails only those features, never messaging.
  let eventsAuthCache = deps.eventsAuth || null;
  const eventsAuth = () => (eventsAuthCache ||= createGoogleAuth({ serviceAccount: serviceAccountJson, scopes: CHAT_REACTION_EVENT_SCOPES }));
  let historyApiCache = deps.historyApi || null;
  const historyApi = () => (historyApiCache ||= createChatApi({ auth: eventsAuth() }));
  const connector = deps.connector || createGoogleChatConnector({ auth, capabilities, api, botUserId: selfId, historyApi, log });
  connector.deliveryIdentity = subscription && auth.clientEmail ? JSON.stringify([subscription, auth.clientEmail]) : "";
  const namespace = `googlechat:${laneKey}`;
  const controlNamespace = `googlechat-controls:${laneKey}`;
  const isControl = event => {
    // Stop and Tick bypass the session queue like /stop, so they reach a turn while it runs.
    if (event.type === 'card' || (event.type === 'reaction' && event.action !== 'engage')) return true;
    // A fork's opening request is a request in its new thread, whatever its text says.
    if (event.fork) return false;
    const text = messageCommandText(event.message, { appCommand: event.appCommand });
    return isStopActiveCommand(text) || (GOOGLE_CHAT_CONTROL_COMMAND.test(text) && !GOOGLE_CHAT_QUEUED_COMMAND.test(text));
  };
  const inboundFor = ({ event, botId, threadKey }) => {
    if (event.type === 'reaction') return reactionInbound({ event, botId, threadKey });
    const normalized = normalizeMessage(event, { botUserId: botId, api });
    // An edit that newly mentions the app runs like a mention, labelled as an edit. A fork's
    // opening request is addressed to the app by construction (only the daemon writes one).
    const message = event.edit ? { ...normalized, trigger: 'edit' } : event.fork ? { ...normalized, mentionsBot: true } : normalized;
    return threadKey === undefined ? message : { ...message, threadKey };
  };
  // The durable id a message or reaction was accepted under (see onEvent / onReactionEvent). A
  // steer rotates row contents together with their ids, so the payload always names its own row.
  const queuedEventId = payload => String(payload.event.type === 'reaction' ? payload.event.reaction?.id || '' : payload.event.message?.name || '');
  const queueKey = payload => {
    if (payload.event.type === 'card') {
      const card = normalizeCardEvent(payload.event);
      return card ? JSON.stringify([card.conversationId, card.threadKey]) : null;
    }
    const message = inboundFor(payload);
    return JSON.stringify([message.conversationId, sessionKeyForMessage(message)]);
  };
  const inboxOptions = {
    conversationKey: queueKey,
    handle: async payload => {
      // A queued message's Steer / Cancel card retires once its message starts on its own.
      if (payload.event.type !== 'card') connector.queuedEventStarted?.({ kind: GOOGLE_CHAT_QUEUE_LANE, eventId: queuedEventId(payload) });
      if (payload.event.type === 'card') {
        const card = normalizeCardEvent(payload.event);
        if (card) await onCard?.(card);
      } else if (payload.event.type === 'reaction') await handleReaction(payload);
      else if (payload.event.fork) await onMessage(inboundFor(payload), { fork: payload.event.fork });
      else await onMessage(inboundFor(payload));
    },
    interrupted: async payload => {
      // A reaction control interrupted by a restart is not re-announced: the reactor can react again.
      if (payload.event.type === 'reaction') return;
      const card = payload.event.type === 'card';
      const message = card ? normalizeCardEvent(payload.event) : inboundFor(payload);
      if (!message) return;
      // A button click concerns only its clicker; never announce it to the whole space.
      const viewer = card ? message.userResourceName : '';
      await connector.post({ conversationId: message.rawConversationId || message.conversationId, threadKey: message.threadKey,
        ...(card && /^users\/[A-Za-z0-9_-]+$/.test(viewer) ? { ephemeralTo: viewer } : {}),
        text: card
          ? "Your button action was interrupted by a gateway restart before its outcome could be confirmed. Reopen the controls to check the current state before trying again."
          : "This request was interrupted before its outcome could be confirmed. External actions may already have happened. Inspect the task before retrying; it was not run again automatically." });
    },
    log,
  };
  // Sessions a thread fork is copying (src/platforms/googlechat/thread-forks.js): their queued
  // messages wait in SQLite, holding no run slot, until the copy is taken. Control commands
  // (/stop, /status, card clicks) have their own lane and are never held.
  const sessionHolds = forkSessionHolds(() => inbox.wake?.());
  const inbox = deps.inbox || (deps.createInbox || createDurableInbox)({
    ...inboxOptions, namespace,
    queuedNamespace: payload => isControl(payload.event) ? controlNamespace : null,
    isReady: sessionHolds.isReady,
  });
  connector.holdSession = sessionHolds.acquire;
  // A fork's opening request, authored by its requester in the fork's new thread, enters the same
  // durable intake as a typed message: the same session queue, run slots and restart handling (an
  // interrupted one is announced, never replayed). Only daemon code reaches this; a Chat event can
  // never carry `fork`, because parseChatEvent builds every event from named fields.
  connector.startForkTurn = ({ space, spaceName = '', threadKey, messageId, sender = {}, text, fork }) => {
    if (!isSpaceName(space) || !isThreadName(threadKey) || !threadKey.startsWith(`${space}/threads/`)
      || !isMessageName(messageId) || !messageId.startsWith(`${space}/messages/`) || !sender.email || !fork?.id) {
      throw new Error('A fork turn needs its space, new thread, request message and requester.');
    }
    const event = { type: 'message', fork,
      space: { name: space, displayName: spaceName || space, spaceType: 'SPACE' },
      message: { name: messageId, text: String(text || ''), argumentText: String(text || ''), thread: { name: threadKey }, threadReply: false,
        createTime: new Date().toISOString(), annotations: [],
        sender: { name: /^users\/[A-Za-z0-9_-]+$/.test(String(sender.name || '')) ? sender.name : '', email: sender.email, displayName: sender.displayName || sender.email, type: 'HUMAN' } } };
    const accepted = acceptMessage({ event, id: messageId, threadKey });
    if (!accepted?.accepted) throw new Error('The fork\'s opening request could not be queued.');
    return accepted;
  };
  const controlInbox = deps.controlInbox || (deps.createInbox || createDurableInbox)({
    ...inboxOptions, namespace: controlNamespace, concurrencyGroup: "platform-controls",
  });
  const noticeInbox = deps.noticeInbox || (deps.createInbox || createDurableInbox)({
    namespace: `googlechat-queue-notices:${laneKey}`, concurrencyGroup: 'platform-events',
    handle: async ({ payload, eventId, position }) => {
      const isQueued = () => getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'").get(namespace, eventId);
      const message = payload.event.type === 'reaction' ? await resolvedReaction(payload, { quiet: true }) : inboundFor(payload);
      if (message && isQueued()) await onMessage(message, { queuedNoticeOnly: true, position, isQueued, queuedEvent: { kind: GOOGLE_CHAT_QUEUE_LANE, eventId } });
    },
    // Queue notices have no engine effects; an interrupted, obsolete position can be omitted.
    log,
  });
  const pendingRows = (conversationId, sessionKey) => getDb().prepare(`SELECT event_id, data FROM inbound_events
    WHERE namespace = ? AND conversation_id = ? AND status = 'queued' ORDER BY rowid`)
    .all(namespace, JSON.stringify([conversationId, sessionKey]));
  const pendingMessage = row => {
    const payload = fromJson(row.data, {});
    return payload.event.type === "reaction" ? resolvedReaction(payload, { quiet: true }) : inboundFor(payload);
  };
  connector.pendingForActivity = pendingActivityReader([namespace], pendingMessage);
  connector.pendingForSession = async ({ conversationId, sessionKey, isEligible = async () => true }) => {
    const eligible = [];
    for (const row of pendingRows(conversationId, sessionKey)) {
      const message = await pendingMessage(row);
      if (message && await isEligible(message)) eligible.push(message);
    }
    return { count: eligible.length, authors: [...new Set(eligible.map(m => m.userId))] };
  };
  connector.cancelPendingForSession = async ({ conversationId, sessionKey, authorId, authorIsAdmin, isEligible = async () => true }) => {
    const eligibility = new Map();
    for (const row of pendingRows(conversationId, sessionKey)) {
      const message = await pendingMessage(row);
      eligibility.set(row.event_id, message && await isEligible(message) ? message.userId : null);
    }
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = pendingRows(conversationId, sessionKey);
      if (rows.some(row => !eligibility.has(row.event_id))) { db.exec('ROLLBACK'); return { allowed: false, changed: true, cancelled: 0 }; }
      if (!authorIsAdmin && rows.some(row => eligibility.get(row.event_id) && eligibility.get(row.event_id) !== authorId)) {
        db.exec('ROLLBACK'); return { allowed: false, cancelled: 0 };
      }
      const cancel = db.prepare("UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND status = 'queued'");
      let cancelled = 0;
      for (const row of rows) cancelled += Number(cancel.run(namespace, row.event_id).changes);
      db.exec('COMMIT');
      for (const row of rows) {
        const fork = fromJson(row.data, {}).event?.fork;
        if (fork) connector.settleFork?.(fork.id);
      }
      if (cancelled) notifyThreadChanged({ channelId: conversationId, threadTs: sessionKey });
      return { allowed: true, cancelled };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  // The busy-thread Steer / Cancel card names one waiting row of THIS subscription's message lane.
  attachQueuedEventControls(connector, { namespaces: { [GOOGLE_CHAT_QUEUE_LANE]: namespace },
    authorOf: row => inboundFor(fromJson(row.data, {})).userId || '' });

  // ── Reactions (Google Workspace Events) ───────────────────────────────────────────────────
  // Workspace Events publish to a topic; the daemon reads it through the subscription. Without a
  // subscription (an endpoint-only connection) nothing could ever arrive, so nothing subscribes.
  const reactionsEnabled = Boolean(reactionTopic && subscription);
  if (reactionTopic && !subscription) log.warn?.("[googlechat] reaction events topic is set but there is no Pub/Sub subscription to read it; reactions and the edit trigger are off");
  const eventsApi = reactionsEnabled ? deps.eventsApi || createChatApi({ auth: eventsAuth() }) : null;
  const subscriptions = reactionsEnabled ? deps.reactionSubscriptions || createReactionSubscriptions({
    client: deps.eventsClient || createWorkspaceEventsClient({ auth: eventsAuth() }),
    listSpaces: () => api.listSpaces(), topic: reactionTopic, log,
  }) : null;
  // Removals seen by this process. A removal can overtake its own addition (separate deliveries);
  // the addition must then never act. Bounded like the thread memory.
  const removedReactions = new Map();
  const spaceCache = new Map();
  const reactionInbound = ({ event, botId, threadKey }) => {
    const { reaction, action, message, space, userId = '', userName = '' } = event;
    const base = normalizeMessage({ message, space }, { botUserId: botId, api });
    const fromApp = message?.sender?.type === 'BOT';
    return makeInbound({
      platform: 'googlechat', conversationId: base.rawConversationId, conversationName: base.conversationName, kind: base.kind,
      threadKey: threadKey ?? base.threadKey, messageId: reaction.id, replyToId: String(message?.name || reaction.messageName),
      userId, userName: userName || userId, userEmail: userId.includes('@') ? userId : '',
      trigger: 'reaction', reactionAction: action,
      // Reacting to the app's own answer continues that task; reacting to a person's message asks
      // the app to act on its text. The reacted text is content: it never runs as a command.
      text: fromApp ? 'Continue the task from this message.' : base.text,
      mentions: fromApp ? [] : base.mentions,
      attachments: fromApp ? [] : base.attachments,
      raw: { ...base.raw, senderName: reaction.userName, reaction: { name: reaction.name, emoji: reaction.emoji, eventTime: reaction.eventTime } },
    });
  };
  // The reactor arrives as users/NNN only, resolved when the reaction acts (not when it arrived),
  // so the mapping is the person's latest recorded one. null = withdrawn or unattributable.
  async function resolvedReaction(payload, { quiet = false } = {}) {
    const { reaction } = payload.event;
    if (payload.event.action !== 'reopen' && removedReactions.has(reaction.name) && Date.parse(removedReactions.get(reaction.name)) >= Date.parse(reaction.eventTime)) return null;
    const users = await getUsers();
    const userId = resolveReactor(reaction.userName, users);
    if (!userId) {
      if (!quiet) {
        log.info?.(`[googlechat] reaction by unmapped user ${reaction.userName} ignored`);
        await logEvent('googlechat_reaction_unmapped', { platform: 'googlechat', channel: `gchat:${reaction.space}`, reactor: reaction.userName, action: payload.event.action });
      }
      return null;
    }
    return inboundFor({ ...payload, event: { ...payload.event, userId, userName: users[userId]?.name || userId } });
  }
  async function handleReaction(payload) {
    const message = await resolvedReaction(payload);
    if (message) await onMessage(message);
  }
  function forgetRemoved(item) {
    removedReactions.set(item.name, item.eventTime);
    if (removedReactions.size > 2000) removedReactions.delete(removedReactions.keys().next().value);
    // A queued (not yet started) action for this reaction is withdrawn. Running work is not undone:
    // removing a Stop after it acted cannot restart anything.
    const withdrawn = getDb().prepare(`UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace IN (?, ?) AND status = 'queued'
      AND json_extract(data, '$.event.reaction.name') = ? RETURNING conversation_id`).all(namespace, controlNamespace, item.name);
    for (const row of withdrawn) notifyInboxThread(row.conversation_id);
  }
  async function fetchReacted(messageName) {
    // chat.bot reaches the app's own and addressed messages; the admin-approved app scope reaches
    // other public messages. A message that is gone or invisible to both cannot be acted on.
    for (const client of [api, eventsApi]) {
      try { return await client.getMessage(messageName); }
      catch (error) {
        // A revoked app-scope approval fails at token minting (400/401): unreadable, not transient.
        if (![403, 404].includes(error?.status) && !(client === eventsApi && [400, 401].includes(error?.status))) throw error;
      }
    }
    return null;
  }
  async function spaceFor(name) {
    const cached = spaceCache.get(name);
    if (cached && cached.until > Date.now()) return cached.space;
    const space = await api.getSpace(name);
    spaceCache.set(name, { space, until: Date.now() + 10 * 60_000 });
    if (spaceCache.size > 500) spaceCache.delete(spaceCache.keys().next().value);
    return space;
  }
  async function onReactionEvent(envelope, attributes) {
    if (!reactionsEnabled) return;
    const activation = getActivationReactions();
    for (const item of parseReactionEvent(envelope, attributes)) {
      // A removed ✅ reopens what that ✅ dismissed (a digest's threads, an Activity entry); any
      // other removal only withdraws its own queued action.
      const removed = item.transition === 'removed';
      if (removed) forgetRemoved(item);
      if (removed && googleChatReactionAction(item.emoji, activation) !== 'ack') continue;
      if (item.userType === 'BOT' || !item.userName) continue;
      const action = removed ? 'reopen' : googleChatReactionAction(item.emoji, activation);
      if (!action) continue;
      if (!reactionIsFresh(item, removed ? 'ack' : action)) {
        log.info?.(`[googlechat] stale ${action} reaction on ${item.messageName} ignored`);
        continue;
      }
      if (!removed && removedReactions.has(item.name) && Date.parse(removedReactions.get(item.name)) >= Date.parse(item.eventTime)) continue;
      // Resolved here so queued work names its author (stop/queue ownership checks read it), and
      // again when it acts. An unattributable reactor never reaches the inbox.
      const users = await getUsers();
      const userId = resolveReactor(item.userName, users);
      if (!userId) {
        log.info?.(`[googlechat] reaction by unmapped user ${item.userName} ignored`);
        await logEvent('googlechat_reaction_unmapped', { platform: 'googlechat', channel: `gchat:${item.space}`, reactor: item.userName, action });
        continue;
      }
      const message = await fetchReacted(item.messageName);
      if (!message || message.name !== item.messageName) {
        log.info?.(`[googlechat] reacted message ${item.messageName} is not readable; ${action} ignored`);
        continue;
      }
      // Never act through another app's output.
      if (action === 'engage' && message.sender?.type === 'BOT' && selfId && message.sender.name !== selfId) continue;
      const space = await spaceFor(item.space).catch(error => { if ([403, 404].includes(error?.status)) return null; throw error; });
      if (!space || space.name !== item.space) continue;
      const kind = /^(DIRECT_MESSAGE|DM)$/i.test(space.spaceType || space.type || '') ? 'dm' : 'other';
      const threadName = String(message.thread?.name || '');
      // Reactions never teach the DM thread memory; they follow what messages established.
      const threadKey = resolveThreadKey({ kind, threadName, seen: { has: n => seenThreads.has(n), add() {} } });
      const payload = { event: { type: 'reaction', reaction: item, action, message, space, userId, userName: users[userId]?.name || userId }, botId: selfId, threadKey };
      const control = action !== 'engage';
      const conversationId = queueKey(payload);
      const position = control ? 0 : Number(getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND conversation_id = ? AND status IN ('queued', 'running')")
        .get(namespace, conversationId).n);
      const accepted = (control ? controlInbox : inbox).accept({ id: item.id, conversationId, payload });
      if (position && accepted?.accepted) {
        try { noticeInbox.accept({ id: item.id, conversationId, payload: { payload, eventId: item.id, position } }); }
        catch (error) { log.warn?.(`[googlechat] queue notice could not be accepted: ${error?.message || error}`); }
      }
    }
  }

  // ── Edit trigger (Workspace Events message updates, same subscriptions as reactions) ────────
  // "Newly mentioned" is judged against the durable inbox: a message already accepted under its
  // own name — its original mention, or an earlier edit — never runs again, whatever the edit.
  const handledMessage = name => Boolean(getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace IN (?, ?) AND event_id = ?")
    .get(namespace, controlNamespace, name));
  function withdrawEdit(item) {
    // The mention was edited away before its queued run started: that run is withdrawn. The row is
    // deleted rather than tombstoned so adding the mention back later still counts as new. An
    // update older than the queued edit (out-of-order delivery) withdraws nothing.
    const at = Date.parse(item.lastUpdateTime);
    for (const ns of [namespace, controlNamespace]) {
      const row = getDb().prepare("SELECT conversation_id,data FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'").get(ns, item.messageName);
      const queued = row ? fromJson(row.data, {}).event : null;
      if (!queued?.edit || !(Date.parse(queued.message?.lastUpdateTime) < at)) continue;
      getDb().prepare("DELETE FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'").run(ns, item.messageName);
      notifyInboxThread(row.conversation_id);
      log.info?.(`[googlechat] mention removed from ${item.messageName} before its edit trigger ran; withdrawn`);
    }
  }
  let warnedNoSelf = false;
  async function onMessageUpdateEvent(envelope, attributes) {
    if (!reactionsEnabled) return;
    for (const item of parseMessageUpdateEvent(envelope, attributes)) {
      // The app's own progress edits arrive here too (about once a second while a turn runs) and
      // are dropped before any lookup; so is every other app's, and any update no person made.
      if (item.senderType === 'BOT' || !item.senderName || !item.lastUpdateTime) continue;
      if (!selfId) {
        // Without the app's own id a mention of THIS app cannot be told from another app's.
        if (!warnedNoSelf) { warnedNoSelf = true; log.warn?.('[googlechat] edit trigger inactive until the app\'s users/… id is known (mention the app once, or set Bot user ID)'); }
        continue;
      }
      if (!mentionsApp(item.message, selfId)) { withdrawEdit(item); continue; }
      if (!editIsFresh(item)) {
        log.info?.(`[googlechat] stale edit of ${item.messageName} ignored`);
        continue;
      }
      if (handledMessage(item.messageName)) continue;
      // The payload names the sender as users/NNN only; the person is resolved through the same
      // recorded mapping reactions use. Unknown or ambiguous resolves to nobody.
      const users = await getUsers();
      const userId = resolveReactor(item.senderName, users);
      if (!userId) {
        log.info?.(`[googlechat] edit by unmapped user ${item.senderName} ignored`);
        await logEvent('googlechat_edit_unmapped', { platform: 'googlechat', channel: `gchat:${item.space}`, sender: item.senderName });
        continue;
      }
      const space = await spaceFor(item.space).catch(error => { if ([403, 404].includes(error?.status)) return null; throw error; });
      if (!space || space.name !== item.space) continue;
      // A DM already answered the message itself; an edit there is not a new request.
      if (/^(DIRECT_MESSAGE|DM)$/i.test(space.spaceType || space.type || '')) continue;
      const threadName = String(item.message.thread?.name || '');
      if (threadName && (!isThreadName(threadName) || !threadName.startsWith(`${item.space}/threads/`))) continue;
      const message = { ...item.message, argumentText: editedArgumentText(item.message, selfId),
        sender: { ...item.message.sender, email: userId, displayName: users[userId]?.name || userId } };
      const event = { type: 'message', edit: true, message, space };
      const normalized = normalizeMessage(event, { botUserId: selfId, seen: seenThreads, api });
      log.info?.(`[googlechat] edit of ${item.messageName} newly mentions the app; accepted`);
      acceptMessage({ event, id: item.messageName, threadKey: normalized.threadKey });
    }
  }

  async function onEvent(envelope, attributes, metadata = {}) {
    const ceType = String(attributes?.["ce-type"] || "");
    if (isReactionEventType(ceType)) return onReactionEvent(envelope, attributes);
    // Only Workspace Events emit message updates (there is no interaction event for an edit).
    // Routed before parseChatEvent, which would otherwise read `{ message }` as a NEW message.
    if (isMessageUpdateEventType(ceType)) return onMessageUpdateEvent(envelope, attributes);
    if (ceType.startsWith(SUBSCRIPTION_LIFECYCLE_PREFIX)) {
      log.info?.(`[googlechat] reaction subscription lifecycle event ${ceType.slice(SUBSCRIPTION_LIFECYCLE_PREFIX.length)}`);
      subscriptions?.reconcile();
      return;
    }
    const event = parseChatEvent(envelope, attributes);
    if (event.type === "membership.added") {
      // The app's own users/NNN id, learned the first time it is added to a space. It is what makes
      // mention detection exact rather than "any bot mention counts".
      const member = event.membership?.member || {};
      if (member.type === "BOT") learnSelf(member.name, "added to a space");
      subscriptions?.reconcile();
      return;
    }
    if (event.type === "membership.removed") { subscriptions?.reconcile(); return; }
    if (event.type === 'card' && event.isDialogEvent) return handleDialog(event, envelope, attributes, metadata);
    if (event.type === 'card') {
      const card = normalizeCardEvent(event);
      // Clicks are the event class most likely to arrive in an unexpected shape or over an
      // unexpected connection; say which path carried each one, and never drop one silently.
      if (!card || !onCard) {
        log.warn?.(`[googlechat] card click dropped (${card ? 'no handler' : 'unrecognized shape'}) via ${metadata.source || 'pubsub'}: ${eventShape(envelope, attributes)}`);
        return;
      }
      log.info?.(`[googlechat] card click received via ${metadata.source || 'pubsub'}: ${card.action.function || 'no action'}`);
      const id = String(metadata.messageId || attributes?.['ce-id'] || createHash('sha256').update(JSON.stringify(envelope)).digest('hex'));
      const payload = { event, botId: selfId };
      return controlInbox.accept({ id: `card:${id}`, conversationId: queueKey(payload), payload });
    }
    if (event.type !== "message") {
      log.info?.(`[googlechat] event ignored (${event.type}) via ${metadata.source || 'pubsub'}: ${eventShape(envelope, attributes)}`);
      return;
    }

    const sender = event.message?.sender || {};
    // Never answer a bot — our own replies come back on the same topic, and two apps in one space
    // answering each other is an unbounded loop with a bill attached.
    if (sender.type === "BOT") return;
    const space = String(event.space?.name || event.message?.space?.name || '');
    const messageName = String(event.message?.name || '');
    const threadName = String(event.message?.thread?.name || '');
    if (!isSpaceName(space) || !isMessageName(messageName) || !messageName.startsWith(`${space}/messages/`)
      || (threadName && (!isThreadName(threadName) || !threadName.startsWith(`${space}/threads/`)))) return;
    const id = String(event.message?.name || metadata.messageId || createHash("sha256").update(JSON.stringify(envelope)).digest("hex"));
    const message = normalizeMessage(event, { botUserId: selfId, seen: seenThreads, api });
    if (!selfId) learnSelf(appUserNameFromInteraction(event.message, { kind: message.kind }), "named in a message sent to the app");
    return acceptMessage({ event, id, threadKey: message.threadKey });
  }

  // A dialog is opened, updated and closed ONLY by the synchronous answer to its own event, so it is
  // handled here, inside the HTTP request, and never queued: the durable inbox would both miss
  // Google's answer window and store the dialog's form (which may hold a credential) in SQLite.
  async function handleDialog(event, envelope, attributes, metadata) {
    const type = event.dialogEventType || 'SUBMIT_DIALOG';
    if (typeof metadata.respond !== 'function') {
      log.warn?.(`[googlechat] dialog event dropped: it arrived via ${metadata.source || 'pubsub'}, which cannot answer synchronously: ${eventShape(envelope, attributes)}`);
      return;
    }
    const card = normalizeCardEvent(event, { dialog: true });
    if (!card || typeof onDialog !== 'function') {
      log.warn?.(`[googlechat] dialog event refused (${card ? 'no handler' : 'unrecognized shape'}): ${eventShape(envelope, attributes)}`);
      metadata.respond(closeDialogResponse({ addOn: event.addOn, text: 'This window is unavailable. Reopen it from the conversation.', ok: false }));
      return;
    }
    log.info?.(`[googlechat] dialog ${type.toLowerCase()} received via ${metadata.source}: ${card.action.function || 'no action'}`);
    metadata.respond(await onDialog(card, { type, addOn: event.addOn }));
  }

  // One intake for every message that may start work — delivered mentions and edit triggers —
  // so both get the same control lane, session queue and queue-position notice.
  function acceptMessage({ event, id, threadKey }) {
    const payload = { event, botId: selfId, threadKey };
    const control = isControl(event);
    const conversationId = queueKey(payload);
    const position = control ? 0 : Number(getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND conversation_id = ? AND status IN ('queued', 'running')")
      .get(namespace, conversationId).n);
    const accepted = (control ? controlInbox : inbox).accept({ id, conversationId, payload });
    if (position && accepted?.accepted) {
      try { noticeInbox.accept({ id, conversationId, payload: { payload, eventId: id, position } }); }
      catch (error) { log.warn?.(`[googlechat] queue notice could not be accepted: ${error?.message || error}`); }
    }
    return accepted;
  }

  const endpoint = String(endpointUrl || "").replace(/\/$/, "");
  const oidcKeys = deps.oidcKeys || createGoogleJwks({ url: GOOGLE_OIDC_CERTS_URL, fetchImpl: deps.fetchImpl });
  const chatKeys = deps.chatKeys || createGoogleJwks({ url: CHAT_SYSTEM_JWKS_URL, fetchImpl: deps.fetchImpl });
  const handler = createGoogleChatWebhook({
    enabled: () => (endpoint || projectNumber) ? true : "Google Chat endpoint is not enabled: set the gateway Public URL and reconnect Google Chat",
    verify: authorization => verifyGoogleChatRequest({ authorization, endpointUrl: endpoint, projectNumber, appServiceAccount, oidcKeys, chatKeys }),
    onEvent, log,
  });

  // An endpoint-only connection has no subscription and therefore nothing to pull.
  const puller = deps.puller || (!subscription ? null : createPubSubPuller({ auth, subscription, onEvent, log, fetchImpl: deps.fetchImpl,
    onFatal: (err) => {
      subscriptions?.stop();
      inbox.stop();
      controlInbox.stop();
      noticeInbox.stop();
      seenThreads.stop();
      onStop?.();
      log.error?.(`[googlechat] transport stopped: ${err?.message || err}`);
      onFatal?.(err);
    } }));
  inbox.start();
  controlInbox.start();
  noticeInbox.start();
  try { puller?.start(); } catch (error) { inbox.stop(); controlInbox.stop(); noticeInbox.stop(); seenThreads.stop(); onStop?.(); throw error; }
  // Reaction subscriptions never gate the messaging transport: a missing admin approval or API
  // shows up as degraded reaction status while messages, commands and cards keep working.
  subscriptions?.start();

  return {
    platform: "googlechat",
    connector,
    puller,
    // Exposed because it IS the transport's behaviour: bot-filtering, dedupe, learning our own user
    // id, normalization. Tests drive it directly, and the HTTP endpoint below feeds it the same
    // event objects Pub/Sub delivers.
    onEvent,
    // The Express route for `POST /api/googlechat/events` (src/web/app.js) calls this.
    handler,
    endpointUrl: endpoint,
    get botUserId() { return selfId; },
    reactionSubscriptions: subscriptions,
    connection: mode,
    get detail() {
      const parts = [googleChatConnectionSummary({ connection: mode, subscription, endpointUrl: endpoint, projectNumber })];
      if (subscriptions) {
        const s = subscriptions.status;
        parts.push(`reactions ${s.error ? `${s.state}: ${s.error}` : s.state === 'starting' ? 'starting' : `${s.active}/${s.spaces} spaces`}`);
      }
      return parts.join("; ");
    },
    async stop() { subscriptions?.stop(); inbox.stop(); controlInbox.stop(); noticeInbox.stop(); seenThreads.stop(); onStop?.(); await puller?.stop(); },
  };
}
