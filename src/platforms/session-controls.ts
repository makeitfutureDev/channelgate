// Loop pacing for the non-Slack surfaces (Teams and Google Chat ingest). The typed commands
// (`/tasks`, `/loop [status|stop]`, `/compact`, `/stop`, `/clear`, `/status`, `/context`) are
// declared once for every chat system in the command registry, gateway/commands.ts, and reach a
// session through the lane of conversation-controls.js. Everything here is scoped to ONE session — the conversation
// plus the session key ingest derived for the message (a native thread, a group chat's
// synthetic `group:<root>` key or the conversation itself for a personal chat). Stopping follows Slack's rule for requests and
// loops alike: any participant admitted to the conversation (`isAuthorized`, checked before any
// command) may stop them, exactly as Slack's `stop`, 🛑, `/stop` and `/clear` do for whoever sends
// them. Only a queued message's own Cancel request button stays its sender's (or an admin's).
//
// Loops are the harness's own `/loop` (gateway/loops.js adopts its ScheduleWakeup/CronCreate
// pacing as durable schedule rows). This module arms them after a delivered foreground turn,
// stops them, and lets a scheduled tick wait for the same session lane a person's
// turn uses, so a tick and a typed request never resume one engine session at the same time.
import { applyLoopWakeup, stopLoops } from "../gateway/loops.js";

// What a loop announcement tells people on surfaces without Slack's bare `stop` word.
export { LOOP_STOP_HINT } from "./command-replies.ts";

type Message = { conversationId: string; userId: string; trigger?: string; text: string };
type LaneWork = { active: { author: string; kind: string }[]; clearing: boolean };
export type SessionLanes = {
  execute(input: { message: { conversationId: string; userId: string }; sessionKey: string; kind?: string; origin?: string;
    queued: (text: string) => Promise<unknown>; work: (signal: AbortSignal) => Promise<unknown> }): Promise<unknown>;
  sessionWork?(conversationId: string, sessionKey: string): LaneWork;
  abortKind?(conversationId: string, sessionKey: string, kind: string): number;
};

// Arm the session's loop from a delivered turn's pacing decision and announce it in the session.
// A refusal is announced too (applyLoopWakeup), because a loop that silently fails to arm looks
// exactly like one that finished.
export async function armSessionLoop({ privateAccess, connector, message, slug, sessionKey, wakeup, log = console }: {
  privateAccess?: boolean; connector: unknown; message: Message; slug: string; sessionKey: string; wakeup: unknown; log?: { warn?: (text: string) => void };
}): Promise<unknown> {
  if (!wakeup) return null;
  try {
    return await (applyLoopWakeup as unknown as (input: Record<string, unknown>) => Promise<unknown>)({ client: connector, channelId: message.conversationId, slug, threadTs: sessionKey, authorId: message.userId, privateAccess, wakeup });
  } catch (error) {
    log.warn?.(`[session-controls] loop could not be armed: ${(error as Error)?.message || error}`);
    return null;
  }
}

// Drop the session's pending ticks (durably, first) and abort a tick already running in its lane.
export function stopSessionLoops(conversationId: string, sessionKey: string, lanes?: SessionLanes | null): number {
  const dropped = (stopLoops as unknown as (channelId: string, threadTs: string) => unknown[])(conversationId, sessionKey).length;
  lanes?.abortKind?.(conversationId, sessionKey, "loop");
  return dropped;
}

// A scheduled loop tick joins the session lane (src/platforms/conversation-controls.js) of the
// surface that owns it, exactly as Slack's tick joins the per-thread run queue: it waits behind a
// running request, a request typed during the tick waits behind it, and `/stop` reaches it. The
// promise resolves once the tick owns the lane, with the function that hands the lane back. A
// lane that refused the tick (the session is being cleared, or it was stopped while waiting)
// resolves with the handle marked aborted.
export function enterConversationLane(lanes: SessionLanes, { conversationId, sessionKey, authorId, handle }: {
  conversationId: string; sessionKey: string; authorId: string; handle: { aborted: boolean; controller: AbortController };
}): Promise<() => void> {
  return new Promise((resolve) => {
    let release: () => void = () => {};
    const finished = new Promise<void>((done) => { release = done; });
    let entered = false;
    const stop = () => { handle.aborted = true; handle.controller.abort(); };
    const refused = () => { if (!entered) { handle.aborted = true; resolve(() => {}); } };
    Promise.resolve(lanes.execute({
      message: { conversationId, userId: authorId }, sessionKey, kind: "loop", origin: "loop_tick",
      // A tick announces itself through its own result; a "queued" line per tick would be noise.
      queued: async () => {},
      work: async (signal) => {
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
        entered = true;
        resolve(release);
        try { await finished; } finally { signal.removeEventListener("abort", stop); }
      },
    })).then(refused, refused);
  });
}
