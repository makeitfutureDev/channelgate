// The command registry: a typed command is declared ONCE here — its names, a pure parser for
// what follows the name, who may run it, which intake paths serve it, whether it is a control
// (answered at once, past a busy work queue) and a handler. The handler holds the command's
// logic and describes its answer as data; it never words a reply and never reaches a chat
// system. Each intake path (Slack's message pipeline, the ingest Microsoft Teams and Google Chat
// share) recognizes its own messages, hands the registry the session's lane, and renders the
// reply descriptions in its own wording (src/slack/command-replies.ts,
// src/platforms/command-replies.ts).
//
// `intakes` records where a command is served TODAY. Adding an intake to a command makes it
// available to more people: that is a product decision, not a refactor.
//
// This is the first slice: /clear, /stop (and /cancel), /context and /status. The commands still
// executed per intake path move here one at a time.
import { CONTROL_COMMAND_NAMES } from "./command-names.ts";
import { forgetSessionContext, readSessionContext, type SessionContext } from "./session-context.ts";
import { sessionSelection } from "./session-selection.ts";

export type CommandIntake = "slack-pipeline" | "platform-ingest";
export type CommandInvocation = { name: string; arg: string };

/** A command's answer, as data. Each chat surface words it; `null` wording means nothing to say. */
export type CommandReply =
  | { kind: "context"; figure: SessionContext | null }
  | { kind: "status"; selection: string; model: string; effort: string; jobs: number }
  | { kind: "stopped"; work: boolean; loops: number; questionsCancelled: boolean }
  | { kind: "clear-in-progress" }
  | { kind: "clearing" }
  | { kind: "cleared"; stoppedWork: boolean; loops: number; questionsCancelled: boolean }
  | { kind: "not-allowed"; command: string; needs: "admin" };
export type CommandEmit = (reply: CommandReply) => Promise<unknown>;

/**
 * One session's work, as the turn lifecycle that owns it exposes it. The two lifecycles end and
 * forget work differently (durable rows, warm processes, question cards, a wait for idle); a
 * command only decides WHAT happens and in which order.
 */
export type SessionLane = {
  /** Requests running or waiting in this session, counting ones accepted but not yet in the lane. */
  workCount(): Promise<number>;
  /** A clear holds the lane until its work has ended; nothing else may clear or start meanwhile. */
  isClearing(): boolean;
  beginClear(): boolean;
  endClear(): void;
  /** Discard requests accepted for this session that have not entered the lane; true when any were. */
  cancelWaiting(): Promise<boolean>;
  /** End the session's loop durably. Returns how many pending ticks were removed. */
  stopLoops(): number;
  /**
   * Stop the running request and everything queued behind it, before anything is awaited, and
   * cancel the session's unanswered question forms with it (`questions`: any were). This is the
   * one step of a stop or clear that cancels them; the lane also retires their cards.
   */
  abort(): { work: boolean; questions: boolean };
  /** Drop the engine session for good, so a late result of the stopped work cannot bring it back. */
  reset(): Promise<void>;
};

export type CommandContext = {
  intake: CommandIntake;
  channelId: string;
  slug: string;
  /** The thread or session key the conversation's turns run under. */
  sessionKey: string;
  actor: string;
  isAdmin: boolean;
  meta: Record<string, unknown>;
  lane?: SessionLane | null;
};

export type Command<Args = unknown> = {
  name: string;
  aliases?: readonly string[];
  summary: string;
  /** Answered at once, never queued behind a running turn: every name must be a control command. */
  control: boolean;
  /** "participant": anyone the conversation admits (the authorization gate ran before any command). */
  may: "participant" | "admin";
  intakes: readonly CommandIntake[];
  /** Pure: what follows the name, as the handler wants it. */
  parse(arg: string): Args;
  run(context: CommandContext, args: Args, emit: CommandEmit): Promise<void>;
};

/** Declare one command with its own argument type; the registry holds them all alike. */
export function defineCommand<Args>(command: Command<Args>): Command {
  return { ...command, run: (context, args, emit) => command.run(context, args as Args, emit) };
}

/** `/name rest` → the name in lower case and the trimmed rest. Null when the text is no command. */
export function parseCommandText(text: unknown): CommandInvocation | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  return match ? { name: match[1].toLowerCase(), arg: (match[2] || "").trim() } : null;
}

export function createCommandRegistry(commands: readonly Command[]) {
  const byName = new Map<string, Command>();
  for (const command of commands) {
    for (const name of [command.name, ...(command.aliases || [])]) {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Invalid command name: ${name}`);
      if (byName.has(name)) throw new Error(`Command /${name} is declared twice.`);
      if (command.control && !CONTROL_COMMAND_NAMES.includes(name)) {
        throw new Error(`Control command /${name} is missing from CONTROL_COMMANDS (src/gateway/command-names.ts), so no transport would route it past a busy queue.`);
      }
      byName.set(name, command);
    }
  }
  const servedOn = (name: string, intake: CommandIntake): Command | null => {
    const command = byName.get(String(name || "").toLowerCase());
    return command && command.intakes.includes(intake) ? command : null;
  };
  return {
    commands,
    get: (name: string): Command | null => byName.get(String(name || "").toLowerCase()) || null,
    /** The commands one intake path serves, by their own names. */
    served: (intake: CommandIntake): string[] => commands.filter((command) => command.intakes.includes(intake)).map((command) => command.name),
    /** The invocation `text` makes on `intake`, or null when it names no command served there. */
    parse(text: unknown, intake: CommandIntake): CommandInvocation | null {
      const invocation = parseCommandText(text);
      return invocation && servedOn(invocation.name, intake) ? invocation : null;
    },
    /** Run the command. False when `intake` does not serve it: the caller carries on as before. */
    async dispatch(invocation: CommandInvocation, context: CommandContext, emit: CommandEmit): Promise<boolean> {
      const command = servedOn(invocation.name, context.intake);
      if (!command) return false;
      if (command.may === "admin" && !context.isAdmin) {
        await emit({ kind: "not-allowed", command: command.name, needs: "admin" });
        return true;
      }
      await command.run(context, command.parse(invocation.arg), emit);
      return true;
    },
  };
}

const noArguments = (): null => null;
function laneOf(context: CommandContext): SessionLane {
  if (!context.lane) throw new Error("This command needs the session's lane.");
  return context.lane;
}

// /stop and /clear share one sequence; a clear goes on to drop the session. Any participant the
// conversation admits may stop or clear the session's running and queued work, whoever asked for
// it, and its loop with it: admission is the whole check.
async function stopSession(context: CommandContext, emit: CommandEmit, clear: boolean): Promise<void> {
  const lane = laneOf(context);
  if (lane.isClearing()) { await emit({ kind: "clear-in-progress" }); return; }
  const waiting = await lane.cancelWaiting();
  if (clear && !lane.beginClear()) { await emit({ kind: "clear-in-progress" }); return; }
  try {
    // Durable first: a loop tick waiting for the session finds its row gone. A loop resumes this
    // session on every tick, so a clear ends it too — the next tick would wake into a blank
    // session and carry on as if it still remembered the task.
    const loops = lane.stopLoops();
    // The live work is stopped BEFORE the session is dropped: otherwise a late-finishing run
    // would post its answer after the clear, or save its session id back over it.
    const halted = lane.abort();
    if (!clear) { await emit({ kind: "stopped", work: halted.work || waiting, loops, questionsCancelled: halted.questions }); return; }
    await emit({ kind: "clearing" });
    await lane.reset();
    forgetSessionContext(context.channelId, context.sessionKey);
    await emit({ kind: "cleared", stoppedWork: halted.work, loops, questionsCancelled: halted.questions });
  } finally {
    if (clear) lane.endClear();
  }
}

const clear = defineCommand({
  name: "clear",
  summary: "Stop this session's work and start a fresh session on the next message.",
  control: true,
  may: "participant",
  intakes: ["slack-pipeline", "platform-ingest"],
  parse: noArguments,
  run: (context, _args, emit) => stopSession(context, emit, true),
});

// Slack's stop is the bare word `stop`, the 🛑 reaction and its native `/stop` (a channel-wide
// sweep): those are Slack conventions with their own notices and stay in src/slack.
const stop = defineCommand({
  name: "stop",
  aliases: ["cancel"],
  summary: "Stop this session's running and queued work, and its loop.",
  control: true,
  may: "participant",
  intakes: ["platform-ingest"],
  parse: noArguments,
  run: (context, _args, emit) => stopSession(context, emit, false),
});

const context = defineCommand({
  name: "context",
  summary: "How much of the model's context window this session's latest request used.",
  control: true,
  may: "participant",
  intakes: ["slack-pipeline", "platform-ingest"],
  parse: noArguments,
  run: async (ctx, _args, emit) => { await emit({ kind: "context", figure: readSessionContext(ctx.channelId, ctx.sessionKey) }); },
});

// Slack's `/status` is its native slash command (the channel's job report, src/slack/app.js): a
// different report, so the session status is not served there.
const status = defineCommand({
  name: "status",
  summary: "What this session runs on, and whether it is busy.",
  control: true,
  may: "participant",
  intakes: ["platform-ingest"],
  parse: noArguments,
  run: async (ctx, _args, emit) => {
    const selection = await sessionSelection(ctx.slug, ctx.sessionKey, ctx.meta);
    const jobs = await laneOf(ctx).workCount();
    await emit({ kind: "status", selection: selection.described(), model: selection.model, effort: selection.effort, jobs });
  },
});

export const COMMANDS = createCommandRegistry([clear, stop, context, status]);
