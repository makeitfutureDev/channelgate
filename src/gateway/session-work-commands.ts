// The commands that look at one session's work, declared in the command registry (commands.ts):
// `/tasks`, `/loop [status|stop]` and the `/compact` refusal. The session's lane says what runs
// and waits; the loop is the gateway's own durable rows (loops.js). The answers are data.
import { engineSupports } from "../engines/registry.js";
import type { CommandContext, CommandEmit, SessionLane } from "./commands.ts";
import { threadLoops } from "./loops.js";
import { resolveThreadEngine } from "./thread-engine.js";

/** One pending loop row of a session, as much of it as an answer shows. */
export type LoopRow = {
  id: string; createdBy?: string; enabled?: boolean; cron?: string; runAt?: string; once?: boolean;
  ticksRemaining?: number; loopReason?: string; prompt?: string; description?: string;
};

const sessionLoops = (context: CommandContext): LoopRow[] => threadLoops(context.channelId, context.sessionKey) as LoopRow[];

export async function runTasksCommand(context: CommandContext, lane: SessionLane, emit: CommandEmit): Promise<void> {
  const waiting = await lane.waiting();
  const work = lane.work();
  const requests = work.active.filter((job) => job.kind !== "loop");
  const mine = (authors: string[]): boolean => authors.length > 0 && authors.every((author) => author === context.actor);
  await emit({ kind: "tasks", clearing: work.clearing,
    running: { requests: requests.length, mine: mine(requests.map((job) => job.author)), loopTicks: work.active.length - requests.length },
    queued: { count: waiting.count, mine: mine(waiting.authors) },
    loops: sessionLoops(context), viewer: context.actor });
}

// Any admitted participant may end the session's loop (the authorization gate ran before any
// command): who started it is shown, and is not a precondition for stopping it.
export async function runLoopCommand(context: CommandContext, lane: SessionLane, stop: boolean, emit: CommandEmit): Promise<void> {
  const loops = sessionLoops(context);
  if (!stop) { await emit({ kind: "loops", loops, viewer: context.actor }); return; }
  await emit({ kind: "loops-stopped", ticks: loops.length ? lane.stopLoopTicks() : null });
}

// A harness that compacts natively takes the text as an ordinary turn; any other is told so.
export async function runCompactCommand(context: CommandContext, emit: CommandEmit): Promise<void | "pass"> {
  const engine = await resolveThreadEngine(context.slug, context.sessionKey, context.meta) as string;
  if (engineSupports(engine, "compact")) return "pass";
  await emit({ kind: "compact-unsupported", engine });
}
