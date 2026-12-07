// The Slack message events: `message`, `app_mention` and the Agent split view's
// `app_context_changed`, plus the passive follow-up observation every inbound message feeds.
// Moved out of src/slack/app.js, which registers them through register() at the place the inline
// registrations stood (test/slack-app-registrations.test.ts pins that order).
import type { App } from "@slack/bolt";
import { getChannelEntry } from "../../config/store.js";
import { getFollowupRemindersEnabled } from "../../config/settings.js";
import { recordActivity } from "../../gateway/followups.js";
import { isOwnSlackPost } from "../../gateway/slack-own-posts.ts";
import { appContextForMessage as appContextForMessageJs, appContextObservedAt, appContextUserId } from "../app-context.js";
import { mentionsBot, processMessageEvent } from "../message-pipeline.js";
import { observeSlackThreadMessage } from "../thread-activity.js";

// The fields of a Slack message event read here (message, message_changed, app_mention).
export interface SlackMessageEvent {
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  event_ts?: string;
  files?: unknown;
  blocks?: unknown;
  attachments?: unknown;
  message?: SlackMessageEvent;
  previous_message?: SlackMessageEvent;
  [field: string]: unknown;
}
interface EnvelopeBody { event_id?: string; [field: string]: unknown }
interface EventArgs { event: SlackMessageEvent; client: unknown; body?: EnvelopeBody }
// ../app-context.js (untyped JavaScript): the context store and the team the message must belong to.
const appContextForMessage = appContextForMessageJs as (store: AppContextStore, event: SlackMessageEvent,
  options: { teamId: string; observedAt: number }) => unknown;

/** A redelivery guard: `add` answers false for a key already seen (src/slack/util.js createTtlSet). */
export interface SeenEvents { add: (key: string) => boolean }
/** The Agent split view's per-viewer context (src/slack/app-context.js createAppContextStore). */
export interface AppContextStore { update: (entry: { teamId: string; userId: string; context: unknown; observedAt: number }) => unknown }

/** What the message handlers need from src/slack/app.js connectAndWire. */
export interface MessageDeps {
  botUserId: string;
  teamId: string;
  seenEvents: SeenEvents;
  activeAppContexts: AppContextStore;
}

// Who does a follow-up observation belong to? Only the gateway's OWN posts map to botUserId —
// any other integration keeps its real identity (its `user`, or its `bot_id` when Slack sends
// no user). Collapsing every bot into botUserId made a foreign bot posting last read as "the
// gateway spoke last", minting false "the bot is waiting for you" reminders. The gateway's own
// post under a person's name arrives without a user too, and is still its own (isOwnSlackPost).
// Exported for tests. (This is only follow-up ATTRIBUTION; whether a bot's post TRIGGERS a run is
// a separate decision made by isIgnorable/trustedBotApps in message-normalize.js, which this does
// not touch.)
export function followupIdentity(event: SlackMessageEvent, botUserId: string): { userId: string; isBot: boolean; isSelf: boolean } {
  const isSelf = isOwnSlackPost(event, botUserId);
  const isBot = Boolean(event.bot_id) || isSelf;
  const userId = isSelf ? botUserId : event.user || event.bot_id || "";
  return { userId, isBot, isSelf };
}

// Passive follow-up observation. Record every real message in a managed public/private channel
// (whether or not it mentions the bot) into the per-thread state used to build each person's
// "awaiting your reply" digest. Bot/automation posts (incl. our own) count only as "who spoke
// last", never as a participant — a thread the bot answered last owes nobody. Never touches DMs.
async function observeForFollowups(event: SlackMessageEvent, botUserId: string): Promise<void> {
  try {
    const sub = event.subtype;
    if (sub && !["file_share", "thread_broadcast", "bot_message", "me_message"].includes(sub)) return;
    if (!getFollowupRemindersEnabled()) return;
    const type = event.channel_type;
    if (type !== "channel" && type !== "group") return; // public/private channels only — not DMs
    const channelId = event.channel;
    if (!channelId) return;
    const entry = await getChannelEntry(channelId);
    if (!entry) return; // only channels the gateway already manages
    const { userId, isBot, isSelf } = followupIdentity(event, botUserId);
    if (!userId) return;
    // Mark this as an "AI turn" when the gateway itself posted (its own message → user===botUserId)
    // or when someone @mentioned the bot. Only threads with at least one AI turn ever get reminders.
    const aiTurn = isSelf || mentionsBot(event.text, botUserId);
    const threadTs = event.thread_ts ?? event.ts;
    const tsMs = Math.floor(Number(event.ts) * 1000);
    recordActivity({
      channelId,
      slug: entry.slug,
      channelName: entry.name,
      threadTs,
      userId,
      isBot,
      aiTurn,
      text: event.text,
      tsMs: Number.isFinite(tsMs) ? tsMs : undefined,
    });
  } catch {
    /* observation is best-effort — never let it disrupt message handling */
  }
}

// Edit-to-mention: if a message is edited to ADD an @mention it didn't have before, treat the
// edited message as a fresh prompt. (Channels only — DMs already answer every message.) Answers
// the event to run, or null when the edit is not one.
function editedIntoMention(incoming: SlackMessageEvent, botUserId: string): SlackMessageEvent | null {
  const m = incoming.message || {};
  const prev = incoming.previous_message || {};
  if (incoming.channel_type === "im") return null; // DMs don't need this
  if (m.bot_id || !m.user || m.user === botUserId) return null;
  if (!mentionsBot(m.text, botUserId) || mentionsBot(prev.text, botUserId)) return null; // only when newly added
  return {
    channel: incoming.channel,
    channel_type: incoming.channel_type,
    user: m.user,
    text: m.text,
    ts: m.ts,
    thread_ts: m.thread_ts,
    files: m.files,
    blocks: m.blocks,
    attachments: m.attachments,
  };
}

export function register(app: App, deps: MessageDeps) {
  const { botUserId, teamId, seenEvents, activeAppContexts } = deps;

  // Agent split-pane context changes are metadata only: no registration, authorization, Slack
  // reads, or engine work happens here. The inner event identifies the viewer; installation
  // authorizations are deliberately ignored, while empty/malformed contexts clear the viewer's
  // cached snapshot.
  app.event("app_context_changed", async ({ event, body }) => {
    const userId = appContextUserId(event, body, teamId);
    if (!userId) return;
    activeAppContexts.update({
      teamId,
      userId,
      context: (event as { context?: unknown })?.context,
      observedAt: appContextObservedAt(event, body),
    });
  });

  app.event("message", (args) => onMessage(args as unknown as EventArgs, deps));

  // Some Slack installations deliver the mention envelope before a canonical `message` event, and
  // app_mention.files is optional. Let either envelope win; the message-level TTL in onMessage
  // prevents a double turn and canonical hydration supplies the complete file list.
  app.event("app_mention", async ({ event: incoming, client, body }) => {
    const eventKey = body?.event_id || `mention:${incoming.channel}:${incoming.event_ts || incoming.ts}`;
    if (!seenEvents.add(eventKey)) return;
    observeSlackThreadMessage(client, incoming, botUserId).catch(() => {});
    await processMessageEvent(incoming, client, { botUserId, teamId, dedupeTrigger: true });
  });
}

async function onMessage({ event: incoming, client, body }: EventArgs, deps: MessageDeps): Promise<void> {
  const { botUserId, teamId, seenEvents, activeAppContexts } = deps;
  let event: SlackMessageEvent | null = incoming;

  // Drop redelivered envelopes (Socket Mode retries on a delayed ack/reconnect) BEFORE any side
  // effect — a repeat would run the whole pipeline again: double tokens, duplicate replies.
  const eventKey = body?.event_id || `msg:${incoming.channel}:${incoming.event_ts || incoming.ts}:${incoming.subtype || ""}`;
  if (!seenEvents.add(eventKey)) return;

  // Slack attaches `app_context` to message.im when available; prefer that exact-turn snapshot.
  // The event-driven map is only a bounded fallback. Channel messages can never consume it.
  const activeViewContext = appContextForMessage(activeAppContexts, incoming, {
    teamId,
    observedAt: appContextObservedAt(incoming, body),
  });

  // Passive follow-up tracking: observe the raw inbound message (any author, mention or not)
  // before gating, so we can later tell each person which threads await their reply.
  observeSlackThreadMessage(client, incoming, botUserId).catch(() => {});
  observeForFollowups(incoming, botUserId).catch(() => {});

  if (incoming.subtype === "message_changed") {
    event = editedIntoMention(incoming, botUserId);
    if (!event) return;
  }

  await processMessageEvent(event, client, { botUserId, teamId, dedupeTrigger: true, activeViewContext });
}
