// Slack messages that arrive while the gateway cannot yet confirm it is still in their channel.
//
// After a Slack disconnect every channel is "unverified" until the membership pass has read the
// bot's complete channel list again (src/slack/bot-membership.js). Nothing may run in a channel in
// that window: if the bot was removed while the connection was down, the run would act for a
// conversation it no longer belongs to. Refusing the message is safe but loses it, so instead the
// message is HELD: saved durably in the inbound queue, the person is told to wait, and it is
// replayed through the ordinary Slack intake once that channel's membership is decided. The replay
// meets the real outcome: a confirmed channel runs the turn, an archived one answers as archived.
//
// Only Slack has this gate (the other chat systems verify membership per request), so this is a
// Slack module wired from server.js.
import { createDurableInbox } from "../platforms/durable-inbox.js";
import { slackMembershipSettled, isMembershipUnverifiedError } from "../gateway/channel-membership.js";
import { countOpenInboundEvents } from "../gateway/inbound-event-store.ts";

export const MEMBERSHIP_WAIT_TEXT = "⏳ I'm reconnecting to Slack, so I can't start on this yet. Please wait: "
  + "I'll pick up your message automatically as soon as the connection is back. No need to send it again.";
// Said instead to a message that arrives once the connection is back but while earlier messages of
// its channel are still held: the connection is not the reason it waits, the earlier messages are.
export const MEMBERSHIP_BEHIND_TEXT = "⏳ I'm still picking up the messages sent here while I was reconnecting to Slack. "
  + "I'll start on this one right after them, in the order they were sent. No need to send it again.";

const NAMESPACE = "slack-membership-hold";

// A replay that meets the gate again (the connection dropped once more between the check and the
// replay) is re-held. Bounded so a channel that never settles cannot cycle one message forever;
// a later pass still starts it.
const MAX_HOLDS = 20;
const WAKE_MS = 5_000;

type SlackEvent = { channel?: string; ts?: string; thread_ts?: string; event_ts?: string; user?: string; [key: string]: unknown };
type SlackClient = { chat: { postMessage: (args: Record<string, unknown>) => Promise<unknown> } };
type HeldOptions = { botUserId?: string; teamId?: string; bypassMention?: boolean; reactionId?: string; activeViewContext?: unknown };
type HeldPayload = { event: SlackEvent; options: HeldOptions; hold: number };
type Replay = (event: SlackEvent, client: SlackClient, options: Record<string, unknown>) => Promise<unknown>;
// The part of src/platforms/durable-inbox.js this module uses. The inbox is JavaScript, and the
// types TypeScript infers from its destructuring defaults omit the required fields.
type HeldInbox = {
  start(): void;
  stop(): void;
  wake(): void;
  accept(event: { id: string; conversationId: string; payload: HeldPayload }): { accepted?: boolean; duplicate?: boolean };
};
type InboxFactory = (options: {
  namespace: string;
  concurrencyGroup: string;
  isReady: (conversationId: string) => boolean;
  handle: (payload: HeldPayload) => Promise<void>;
  interrupted: (payload: HeldPayload) => Promise<void>;
}) => HeldInbox;
type SlackManager = { getClient?: () => SlackClient | null; snapshot?: () => { connected?: boolean } };

// Only a plain incoming message is held. Clicks that continue an earlier exchange (busy-thread and
// harness choices, question answers, queued forks) own records with their own lifetimes and keep
// their existing failure path.
const HOLDABLE_OPTIONS = new Set(["botUserId", "teamId", "bypassMention", "reactionId", "activeViewContext", "dedupeTrigger", "heldReplay", "onHeldTurnAccepted"]);

function holdableOptions(options: Record<string, unknown> = {}): HeldOptions | null {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && value !== null && value !== false && !HOLDABLE_OPTIONS.has(key)) return null;
  }
  const kept: HeldOptions = {};
  if (typeof options.botUserId === "string") kept.botUserId = options.botUserId;
  if (typeof options.teamId === "string") kept.teamId = options.teamId;
  if (options.bypassMention === true) kept.bypassMention = true;
  if (typeof options.reactionId === "string") kept.reactionId = options.reactionId;
  // The assistant view a DM message was sent from: plain data, so it survives the queue as JSON.
  if (options.activeViewContext && typeof options.activeViewContext === "object") {
    try { kept.activeViewContext = JSON.parse(JSON.stringify(options.activeViewContext)); } catch { return null; }
  }
  return kept;
}

export function createSlackMembershipHold({
  slack,
  replay,
  isSettled = slackMembershipSettled,
  createInbox = createDurableInbox as unknown as InboxFactory,
  openHolds = (channelId: string) => countOpenInboundEvents(NAMESPACE, channelId),
  log = console,
}: {
  slack: SlackManager;
  replay: Replay;
  isSettled?: (channelId: string) => boolean;
  createInbox?: InboxFactory;
  openHolds?: (channelId: string) => number;
  log?: Pick<Console, "log" | "error">;
}) {
  let timer: ReturnType<typeof setInterval> | null = null;
  const connectedClient = () => (slack.snapshot?.().connected ? slack.getClient?.() ?? null : null);
  const inbox = createInbox({
    namespace: NAMESPACE,
    // Its own slots: a held turn never takes capacity from Teams or Google Chat intake.
    concurrencyGroup: NAMESPACE,
    isReady: (channelId: string) => Boolean(connectedClient()) && isSettled(channelId),
    // The row is done once the replayed turn is durable in active_runs (or the intake answered it
    // without a turn: a denial, a command). Boot recovery owns the turn from there, so the row
    // never holds a channel's queue for a whole model turn.
    async handle(payload: HeldPayload) {
      const client = connectedClient();
      if (!client) throw new Error("Slack disconnected before the held message could be replayed");
      await new Promise<void>((resolve, reject) => {
        replay(payload.event, client, {
          ...payload.options,
          // The original envelope already passed the mention gate and its duplicate claim.
          bypassMention: true,
          dedupeTrigger: false,
          heldReplay: payload.hold,
          onHeldTurnAccepted: () => resolve(),
        }).then(() => resolve(), reject);
      });
    },
    // A restart landed between the replay starting and its turn becoming durable. Nothing ran
    // yet that could repeat, so ask the person rather than guessing.
    async interrupted(payload: HeldPayload) {
      const client = connectedClient();
      if (!client) throw new Error("Slack is not connected");
      await client.chat.postMessage({
        channel: payload.event.channel,
        thread_ts: payload.event.thread_ts ?? payload.event.ts,
        text: "⚠️ The gateway restarted while it was picking up your message. Please send it again.",
      });
    },
  });

  // Hold one message. Returns false when it cannot be held (an interactive continuation, a full
  // queue, the hold cap); the caller then keeps its existing path.
  async function holdMessage(event: SlackEvent, client: SlackClient, options: Record<string, unknown>, notice: string, why: string): Promise<boolean> {
    const kept = holdableOptions(options);
    if (!kept || !event?.channel || !event.ts) return false;
    const previous = typeof options.heldReplay === "number" ? options.heldReplay : 0;
    const hold = previous + 1;
    if (hold > MAX_HOLDS) return false;
    try {
      // A message and its app_mention companion share one id, so only one of them is held.
      const accepted = inbox.accept({ id: `${event.channel}:${event.ts}#${hold}`, conversationId: event.channel, payload: { event, options: kept, hold } });
      if (accepted.duplicate) return true;
    } catch (error) {
      log.error(`[slack] could not hold a message until membership is verified: ${(error as Error)?.message || error}`);
      return false;
    }
    log.log(`[slack] held a message in ${event.channel} ${why} (hold ${hold})`);
    // The person was already told on the first hold; a re-hold stays quiet.
    if (hold === 1) {
      await client.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, text: notice })
        .catch((error: unknown) => log.error(`[slack] membership wait notice failed: ${(error as Error)?.message || error}`));
    }
    return true;
  }

  return {
    start() {
      inbox.start();
      // Membership confirmations also arrive one channel at a time (a join event), so poll the
      // readiness of held channels as well as waking on every completed pass.
      timer ||= setInterval(() => inbox.wake(), WAKE_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      inbox.stop();
    },
    wake() { inbox.wake(); },
    // A message that met the membership gate.
    hold(event: SlackEvent, client: SlackClient, options: Record<string, unknown> = {}): Promise<boolean> {
      return holdMessage(event, client, options, MEMBERSHIP_WAIT_TEXT, "until Slack membership is verified");
    },
    // A message the gate let through while its channel still has held messages that are not yet
    // durable turns: it joins the end of that channel's queue, so the channel's turns are accepted
    // in the order its messages arrived. The held rows drain on their own as soon as the gate is
    // settled (accept() pumps the queue), so this waits only for the replays ahead of it. A replay
    // is the head of that queue and is never held behind itself.
    async holdBehind(event: SlackEvent, client: SlackClient, options: Record<string, unknown> = {}): Promise<boolean> {
      if (typeof options.heldReplay === "number" || !event?.channel || !event.ts) return false;
      if (!holdableOptions(options) || openHolds(event.channel) === 0) return false;
      return holdMessage(event, client, options, MEMBERSHIP_BEHIND_TEXT, "behind the channel's earlier held messages");
    },
  };
}

export type SlackMembershipHold = ReturnType<typeof createSlackMembershipHold>;

let installed: SlackMembershipHold | null = null;
export function installSlackMembershipHold(hold: SlackMembershipHold | null) { installed = hold; }

// The intake's entry point: hold the message when the failure is the membership gate and a hold
// is installed. False means "not held": the caller reports the failure as before.
export async function holdForMembership(error: unknown, event: SlackEvent, client: SlackClient, options: Record<string, unknown> = {}) {
  if (!installed || !isMembershipUnverifiedError(error)) return false;
  return installed.hold(event, client, options);
}

// The intake's second entry point, once the channel's registration passed (an archived channel
// has already answered as archived by then): hold a plain message behind the channel's held ones.
// False means "nothing held here": the caller goes on as before.
export async function holdBehindHeldMessages(event: SlackEvent, client: SlackClient, options: Record<string, unknown> = {}) {
  if (!installed) return false;
  return installed.holdBehind(event, client, options);
}
