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
// Declared here: /help, /status, /tasks, /context, /compact, /loop [status|stop], /btw, /stop (and
// /cancel), /clear, /model, /license, /effort, /harnesses, /resume, /menu, /delete and /clean (read
// from the request, after its directives: a message-stage command), and the settings
// definitions' own /mode, /auto, /lean, /network, /workdir, /folders, /drive, /agent-description,
// /agent-examples, /agent-hidden and /vpn (settings/setting-commands.ts). The handlers with more
// than a few lines live beside this file (runtime-commands.ts, session-work-commands.ts,
// session-commands.ts, delete-command.ts). Still executed per intake path: Slack's /fork, /sudo,
// /next and its retired /engine and /files pointers (src/slack/message-pipeline.js); the personal
// commands (gateway/chat-home.ts); and each chat system's own settings, files and jobs commands.
// Slack's native slash commands /model, /license and /effort reach the same declarations
// (src/slack/runtime-slash.ts): a native command may arrive outside any session.
import { getDefaultEffort } from "../config/settings.js";
import { effortBelongsToModel, fallbackEffortFor } from "../engines/registry.js";
import { CONTROL_COMMANDS, CONTROL_COMMAND_NAMES, SLACK_PIPELINE_COMMAND_NAMES } from "./command-names.ts";
import { dispatchChatFeature } from "./chat-feature.ts";
import { runRuntimeCommand, type LicenseOption, type PickedLicense, type RuntimeCommand } from "./runtime-commands.ts";
import { forgetSessionContext, readSessionContext, type SessionContext } from "./session-context.ts";
import { sessionSelection } from "./session-selection.ts";
import type { SessionFollowed } from "./settings/types.ts";
import { conversationConnectionsLine } from "./connection-availability.ts";
import { runCompactCommand, runLoopCommand, runTasksCommand, type LoopRow } from "./session-work-commands.ts";
import { cleanArgument, runCleanCommand, runResumeCommand } from "./session-commands.ts";
import { runDeleteCommand, type DeletionTarget } from "./delete-command.ts";
import { harnessListText, harnessesSupporting } from "./settings/runtime.ts";
import { settingCommands } from "./settings/setting-commands.ts";
import { diagnostics } from "./chat-diagnostics.ts";
import { goalStatus } from "./chat-work.ts";
import { forgetCheckpoints, rewind } from "./chat-checkpoints.ts";
import { SIDE_QUESTION_NO_SESSION, SIDE_QUESTION_STARTED, askSideQuestion } from "./side-question.ts";

export type CommandIntake = "slack-pipeline" | "platform-ingest";
export type CommandInvocation = { name: string; arg: string };

/** A command's answer, as data. Each chat surface words it; `null` wording means nothing to say. */
export type CommandReply =
  | { kind: "context"; figure: SessionContext | null }
  | { kind: "status"; selection: string; model: string; effort: string; jobs: number; connections?: string }
  // `finished`: the running request's answer was already going out when the stop arrived, so it
  // was not stopped (gateway/thread-turn-queue.ts claimStop).
  | { kind: "stopped"; work: boolean; loops: number; questionsCancelled: boolean; finished?: boolean }
  | { kind: "clear-in-progress" }
  | { kind: "clearing" }
  | { kind: "cleared"; stoppedWork: boolean; loops: number; questionsCancelled: boolean }
  | { kind: "not-allowed"; command: string; needs: "admin" }
  /** The commands this intake serves, each with the line its declaration gives that intake. */
  | { kind: "help"; commands: readonly CommandHelp[] }
  /** An answer the feature behind the command worded itself (the approved-harness list, a refusal of the engine selection). */
  | { kind: "said"; text: string }
  | { kind: "tasks"; clearing: boolean; running: { requests: number; mine: boolean; loopTicks: number }; queued: { count: number; mine: boolean }; loops: readonly LoopRow[]; viewer: string }
  | { kind: "loops"; loops: readonly LoopRow[]; viewer: string }
  /** `ticks` null: no loop was running. */
  | { kind: "loops-stopped"; ticks: number | null }
  | { kind: "compact-unsupported"; engine: string }
  | { kind: "model"; selection: string; model: string; harnesses: readonly { id: string; label: string }[]; models: readonly string[]; licenseStep: boolean }
  /** The surface answers /model with its own picker; nothing was read from the text. */
  | { kind: "model-picker" }
  | { kind: "model-usage" }
  // `working` (only ever true): the session had work when the change was stored. It is saved all
  // the same: the request that is running finishes on what it started with.
  | { kind: "model-saved"; selection: string; model: string; working?: true }
  | { kind: "harness-unlicensed"; harness: string }
  /** `licenses` null: the harness has one license here, so there is no choice. */
  | { kind: "license"; selection: string; harness: string; licenses: readonly LicenseOption[] | null }
  | { kind: "license-single"; harness: string }
  | { kind: "license-unknown"; problem: string; harness: string; licenses: readonly LicenseOption[] }
  | { kind: "license-saved"; selection: string; inherited: boolean; working?: true }
  | { kind: "effort"; effort: string; available: readonly string[] }
  | { kind: "effort-unknown"; available: readonly string[] }
  | { kind: "effort-saved"; effort: string; working?: true }
  // The same three commands with the word `channel`: the conversation's default, shown and saved.
  // `keeps`: what the session it was asked in still runs on of its own (empty outside a session).
  // `working` (only ever true): that session was reset by the change while it had work.
  | { kind: "model-default"; selection: string; model: string; harnesses: readonly { id: string; label: string }[]; models: readonly string[]; licenseStep: boolean }
  | { kind: "model-default-usage" }
  | { kind: "model-default-saved"; selection: string; model: string; keeps: readonly SessionKeeps[]; session?: SessionFollowed; working?: true }
  | { kind: "license-default"; selection: string; harness: string; licenses: readonly LicenseOption[] | null }
  /** `inherited`: the conversation names no license of its own any more; `selection` is what it follows. */
  | { kind: "license-default-saved"; selection: string; inherited: boolean; keeps: readonly SessionKeeps[]; session?: SessionFollowed; working?: true }
  /** The text after `/license`, scope word included, is the whole name of this license: nothing was changed. */
  | { kind: "license-scope-word"; license: LicenseOption }
  | { kind: "effort-default"; effort: string; available: readonly string[] }
  | { kind: "effort-default-saved"; effort: string; keeps: readonly SessionKeeps[]; session?: SessionFollowed; working?: true }
  /** A value typed outside any session without the word `channel`: nothing was changed. */
  | { kind: "runtime-needs-session"; command: RuntimeCommand }
  // `/resume <command or id>` refused before any lookup: the session is working, or runs `/clean`.
  | { kind: "resume-working" }
  | { kind: "resume-clean-session" }
  // `/clean`: the session now runs bare, waiting for its message; `/clean off`: it runs as the
  // conversation does again from its next message.
  | { kind: "clean-on" }
  | { kind: "clean-off" }
  // `/menu`: this session's reply menu, drawn by each chat system under its answer.
  | { kind: "menu" }
  // `/delete` refused: the message is in no thread or session it can name, or the session has work.
  | { kind: "delete-outside-thread" }
  | { kind: "delete-working" }
  /** The chat system could not read or reach the thread: nothing was decided. */
  | { kind: "delete-failed"; error: string }
  /** A deletion of `count` messages that will take noticeable time has begun. */
  | { kind: "delete-started"; count: number }
  // `othersKept`: the chat system lets the bot remove only its own messages, so people's stay.
  // `left`: messages it could not remove. `sessionReset`: the session starts fresh.
  | { kind: "deleted"; deleted: number; left: number; othersKept: boolean; sessionReset: boolean; chatSystem: string };
/**
 * What a session still runs on where the conversation's new default does not reach it: its own
 * pin (`pin`), or the license its live session started on (`session`).
 */
export type SessionKeeps = { setting: "harness" | "model" | "effort"; value: string; why: "pin" | "session" };
/** One served command as /help lists it. `line` null: the declaration words none for this intake. */
export type CommandHelp = { name: string; summary: string; line: string | null };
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
  abort(): { work: boolean; questions: boolean; finished?: boolean };
  /** Drop the engine session for good, so a late result of the stopped work cannot bring it back. */
  reset(): Promise<void>;
  /**
   * What holds the lane right now, read synchronously: a command that checks it and then changes
   * the session with no await in between cannot race a request that is just starting.
   */
  work(): { active: { author: string; kind: string }[]; clearing: boolean };
  /** Requests accepted for this session that wait outside `work()`, with who sent them. */
  waiting(): Promise<{ count: number; authors: string[] }>;
  /**
   * End only the session's loop: its pending ticks durably, then a tick already in the lane.
   * Never a person's request. Returns how many pending ticks were removed.
   */
  stopLoopTicks(): number;
};

export type CommandContext = {
  intake: CommandIntake;
  channelId: string;
  slug: string;
  /**
   * The thread or session key the conversation's turns run under. Empty only where a command
   * arrives outside any session (a native slash command typed at the top of a conversation):
   * there is no lane then, and a command that needs a session says so.
   */
  sessionKey: string;
  actor: string;
  isAdmin: boolean;
  meta: Record<string, unknown>;
  lane?: SessionLane | null;
  /**
   * The surface's own proof that `actor` may talk in the conversation right now, for a surface
   * that reaches the registry without a message its intake admitted (a native slash command).
   * It throws its own refusal. Absent: the intake admitted the message before any command ran.
   */
  admission?: () => Promise<void>;
  /** The surface answers a bare /model with its own picker (Slack's wizard); typed text after the name is always the grammar. */
  nativeRuntimePicker?: boolean;
  /** The license step a native picker already ran for the harness its /model names; typed text has none. */
  picked?: PickedLicense | null;
  /** The message carries files: a message-stage command with nothing after it still has a request. */
  withAttachments?: boolean;
  /** What `/delete` reaches for this message (delete-command.ts); absent: no thread can be told. */
  deletion?: DeletionTarget | null;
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
  /**
   * What may follow the name for the text to be this command on an intake, when not anything may.
   * A control command's tail is also bound by its entry in CONTROL_COMMANDS (`/loop 5m <task>` is
   * a request for the harness's own loop). Text that does not fit is not a command at all.
   */
  accepts?: Partial<Record<CommandIntake, (arg: string) => boolean>>;
  /** How /help lists the command on each intake, in that surface's own form. */
  help?: Partial<Record<CommandIntake, string>>;
  /**
   * A MESSAGE-stage command: read as the first word of a request, after the message's own
   * directives (a harness directive, `ask #channel`), never by name at the command stage and never
   * a control. `match` reads it from the message text and returns what follows it (null: the text
   * does not start with it). Its handler returns "pass" when the rest of the message is a request
   * to run; the intake then runs that rest (`readMessage`, `dispatchMessage`).
   */
  message?: { match(text: string): string | null };
  /** Pure: what follows the name, as the handler wants it. */
  parse(arg: string): Args;
  /** "pass": the text is not answered here after all and carries on as an ordinary message. */
  run(context: CommandContext, args: Args, emit: CommandEmit): Promise<void | "pass">;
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
      if (command.message && command.control) throw new Error(`Command /${name} cannot be both a control and read from a message.`);
      if (command.control && !CONTROL_COMMAND_NAMES.includes(name)) {
        throw new Error(`Control command /${name} is missing from CONTROL_COMMANDS (src/gateway/command-names.ts), so no transport would route it past a busy queue.`);
      }
      byName.set(name, command);
    }
  }
  const servedOn = (name: string, intake: CommandIntake): Command | null => {
    const command = byName.get(String(name || "").toLowerCase());
    return command && !command.message && command.intakes.includes(intake) ? command : null;
  };
  const admitted = async (command: Command, context: CommandContext, emit: CommandEmit): Promise<boolean> => {
    if (command.may !== "admin" || context.isAdmin) return true;
    await emit({ kind: "not-allowed", command: command.name, needs: "admin" });
    return false;
  };
  // The tail a transport routes as this control, from the one list (command-names.ts), then the
  // command's own rule for the intake.
  const fits = (command: Command, invocation: CommandInvocation, intake: CommandIntake): boolean => {
    const name = String(invocation.name || "").toLowerCase();
    const tail = CONTROL_COMMANDS.find((spec) => spec.name === name)?.args ?? "any";
    if (tail === "none" && invocation.arg) return false;
    if (tail !== "any" && tail !== "none" && invocation.arg && !tail.includes(invocation.arg.toLowerCase())) return false;
    return command.accepts?.[intake]?.(invocation.arg) ?? true;
  };
  const accepted = (invocation: CommandInvocation, intake: CommandIntake): Command | null => {
    const command = servedOn(invocation.name, intake);
    return command && fits(command, invocation, intake) ? command : null;
  };
  return {
    commands,
    get: (name: string): Command | null => byName.get(String(name || "").toLowerCase()) || null,
    /** The commands one intake path serves, by their own names. */
    served: (intake: CommandIntake): string[] => commands.filter((command) => command.intakes.includes(intake)).map((command) => command.name),
    /** What /help lists on one intake: every command served there, in declaration order. */
    help: (intake: CommandIntake): CommandHelp[] => commands.filter((command) => command.intakes.includes(intake))
      .map((command) => ({ name: command.name, summary: command.summary, line: command.help?.[intake] ?? null })),
    /** The invocation `text` makes on `intake`, or null when it is no command served there. */
    parse(text: unknown, intake: CommandIntake): CommandInvocation | null {
      const invocation = parseCommandText(text);
      return invocation && accepted(invocation, intake) ? invocation : null;
    },
    /** True when `intake` serves the name but what follows it is not the command: ordinary text. */
    declines(invocation: CommandInvocation, intake: CommandIntake): boolean {
      const command = servedOn(invocation.name, intake);
      return Boolean(command) && !fits(command!, invocation, intake);
    },
    /** Run the command. False when `intake` does not answer it: the caller carries on as before. */
    async dispatch(invocation: CommandInvocation, context: CommandContext, emit: CommandEmit): Promise<boolean> {
      const command = accepted(invocation, context.intake);
      if (!command) return false;
      if (!(await admitted(command, context, emit))) return true;
      return (await command.run(context, command.parse(invocation.arg), emit)) !== "pass";
    },
    /** The message-stage command `text` starts with on `intake`, and what follows it; null for none. */
    readMessage(text: unknown, intake: CommandIntake): CommandInvocation | null {
      for (const command of commands) {
        if (!command.message || !command.intakes.includes(intake)) continue;
        const arg = command.message.match(String(text ?? ""));
        if (arg !== null) return { name: command.name, arg };
      }
      return null;
    },
    /**
     * Run a message-stage command. False when it is not answered here: the intake carries on with
     * the invocation's `arg` as the message's text.
     */
    async dispatchMessage(invocation: CommandInvocation, context: CommandContext, emit: CommandEmit): Promise<boolean> {
      const command = byName.get(String(invocation.name || "").toLowerCase());
      if (!command?.message || !command.intakes.includes(context.intake)) return false;
      if (!(await admitted(command, context, emit))) return true;
      return (await command.run(context, command.parse(invocation.arg), emit)) !== "pass";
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
    if (!clear) { await emit({ kind: "stopped", work: halted.work || waiting, loops, questionsCancelled: halted.questions, ...(halted.finished ? { finished: true } : {}) }); return; }
    await emit({ kind: "clearing" });
    await lane.reset();
    forgetSessionContext(context.channelId, context.sessionKey);
    forgetCheckpoints(context.channelId, context.sessionKey);
    await emit({ kind: "cleared", stoppedWork: halted.work, loops, questionsCancelled: halted.questions });
  } finally {
    if (clear) lane.endClear();
  }
}

const BOTH: readonly CommandIntake[] = ["slack-pipeline", "platform-ingest"];
const INGEST: readonly CommandIntake[] = ["platform-ingest"];
const rest = (arg: string): string => arg;
const bare = (arg: string): boolean => !arg;

// Each chat system has its own guide (a card or a long message, src/slack/help.js and the two
// help.js files under src/platforms); what it lists of the registry comes from these declarations.
const help = defineCommand({
  name: "help",
  summary: "What I can do here and the commands this conversation answers.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/help` — show this guide", "platform-ingest": "/help" },
  parse: noArguments,
  run: async (ctx, _args, emit) => { await emit({ kind: "help", commands: COMMANDS.help(ctx.intake) }); },
});

// Slack's `/status` is its native slash command (the channel's job report, src/slack/handlers/commands.ts): a
// different report, so the session status is not served there.
const status = defineCommand({
  name: "status",
  summary: "What this session runs on, and whether it is busy.",
  control: true,
  may: "participant",
  intakes: INGEST,
  help: { "platform-ingest": "/status" },
  parse: noArguments,
  run: async (ctx, _args, emit) => {
    const selection = await sessionSelection(ctx.slug, ctx.sessionKey, ctx.meta);
    const jobs = await laneOf(ctx).workCount();
    // The selected connections this session's harness cannot open, resolved as a turn of the
    // person asking would resolve them (the session's own additions and their own grants
    // included). A thread is never told about them on its own; this is where a person reads them. "" when it opens
    // them all.
    const connections = await conversationConnectionsLine(ctx.meta, selection.engine, { slug: ctx.slug, threadKey: ctx.sessionKey, authorId: ctx.actor });
    await emit({ kind: "status", selection: selection.described(), model: selection.model, effort: selection.effort, jobs, ...(connections ? { connections } : {}) });
  },
});

const tasks = defineCommand({
  name: "tasks",
  summary: "What is running and queued in this session, and its loop.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/tasks` — what is running and queued in this thread, and its loop", "platform-ingest": "/tasks" },
  parse: noArguments,
  run: (ctx, _args, emit) => runTasksCommand(ctx, laneOf(ctx), emit),
});

const context = defineCommand({
  name: "context",
  summary: "How much of the model's context window this session's latest request used.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/context [all]` — last input tokens and optional prompt breakdown", "platform-ingest": "/context" },
  parse: rest,
  run: async (ctx, arg, emit) => {
    if (arg.toLowerCase() === "all") await emit({ kind: "said", text: await diagnostics(ctx, "context") });
    else await emit({ kind: "context", figure: readSessionContext(ctx.channelId, ctx.sessionKey) });
  },
});

// Not a control: on a harness that compacts natively the text IS the turn. Only the refusal on
// the others is answered here. Slack hands the harness whatever follows the name; the shared
// ingest treats `/compact` with a tail as an ordinary message.
// Slack's help line names the harnesses by their adapters' `supports.compact`, read when /help
// is: a license-only harness appears once a license of it exists.
function compactHelpLine(): string {
  const compacts = harnessesSupporting("compact");
  const others = harnessesSupporting("compact", false);
  const where = [harnessListText(compacts), others.length ? `${harnessListText(others)} → use \`/clear\`` : ""].filter(Boolean).join("; ");
  return `• \`/compact\` — compact this thread's history on harnesses that support it${where ? ` (${where})` : ""}`;
}
const compact = defineCommand({
  name: "compact",
  summary: "Compact this session's history on a harness that supports it.",
  control: false,
  may: "participant",
  intakes: BOTH,
  accepts: { "platform-ingest": bare },
  help: {
    get "slack-pipeline"() { return compactHelpLine(); },
    "platform-ingest": "/compact",
  },
  parse: noArguments,
  run: (ctx, _args, emit) => runCompactCommand(ctx, emit),
});

// `/loop`, `/loop status` and `/loop stop`. `/loop <interval> <task>` asks the harness for its
// own loop and runs as an ordinary turn (CONTROL_COMMANDS bounds the tail).
const loop = defineCommand({
  name: "loop",
  summary: "Show this session's loop, or end it with `stop`.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/loop [status|stop]` — show this thread's loop, or end only the loop (`/loop 5m <task>` still asks Claude Code to start one)", "platform-ingest": "/loop [stop]" },
  parse: (arg) => arg.toLowerCase() === "stop",
  run: (ctx, stop, emit) => runLoopCommand(ctx, laneOf(ctx), stop, emit),
});

// `/btw <question>`: a side question about this session's work, answered from a fork of the
// session while its own work keeps running (side-question.ts). A control, so it never waits
// behind that work; the answer is posted into the session through the same reply as the command's.
const btw = defineCommand({
  name: "btw",
  summary: "Ask a side question about this session's work without interrupting it or adding to it.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/btw <question>` — a side question about this thread's work, answered while it keeps running and not added to the conversation", "platform-ingest": "/btw <question>" },
  parse: rest,
  async run(ctx, question, emit) {
    if (!ctx.sessionKey) { await emit({ kind: "said", text: SIDE_QUESTION_NO_SESSION }); return; }
    const started = await askSideQuestion({ channelId: ctx.channelId, slug: ctx.slug, sessionKey: ctx.sessionKey, authorId: ctx.actor, question,
      post: (text) => emit({ kind: "said", text }) });
    await emit({ kind: "said", text: "refused" in started ? started.refused : SIDE_QUESTION_STARTED });
  },
});

// A command with an objective is an ordinary queued turn (chat-work.ts). Only inspections
// and setting changes jump the queue. The control argument list enforces this on every intake.
const workCommands = Object.entries({
  goal: "Give a task with completion criteria, check /goal status or use /goal stop.",
  persistent: "Use persistent effort on Astra 6.3 (on, off or status), or give a one-off goal.",
  doctor: "Check setup, context or skills. Use /doctor prompt-audit, instructions or fix to review changes.",
  memory: "Inspect instruction sources and channel memory counts.",
  usage: "Show this channel’s monthly spend and the selected license’s quota.",
  mcp: "Show shared server selections and compatibility warnings.",
  skills: "List shared skills offered on the last turn.",
  rewind: "List available checkpoints or drop N recent exchanges from context.",
  plan: "Draft an implementation plan for review.",
  learn: "Propose reusable rules or skills from this conversation.",
}).map(([name, summary]) => defineCommand({
  name, summary, control: name !== "plan" && name !== "learn", may: "participant", intakes: BOTH,
  help: { "slack-pipeline": "• `/" + name + "` — " + summary, "platform-ingest": "/" + name },
  parse: rest,
  async run(ctx, arg, emit) {
    if (name === "plan" || name === "learn") return "pass";
    const option = arg.toLowerCase();
    if (name === "persistent") {
      const current = await sessionSelection(ctx.slug, ctx.sessionKey, ctx.meta);
      const inherited = ctx.meta.effort || getDefaultEffort(current.engine);
      const enabled = (current.effort || inherited) === "persistent"
        && effortBelongsToModel("persistent", current.engine, current.model);
      if (option === "status" || (option === "off" && !enabled && current.rawEffort !== "persistent")) {
        await emit({ kind: "said", text: "Persistent effort is " + (enabled ? "on" : "off") + " for this thread." });
        return;
      }
      const reset = inherited === "persistent" ? fallbackEffortFor(current.engine, current.model) || "default" : "default";
      return runRuntimeCommand("effort", ctx, ctx.lane ?? null, option === "off" ? reset : "persistent", emit);
    }
    const text = name === "goal" ? goalStatus(ctx.channelId, ctx.sessionKey, option === "stop" || option === "clear")
      : name === "rewind" ? await rewind(ctx, arg)
      : await diagnostics(ctx, name === "doctor" && option ? "doctor " + option : name);
    await emit({ kind: "said", text });
  },
}));

// Slack's stop is the bare word `stop`, the 🛑 reaction and its native `/stop` (a channel-wide
// sweep): those are Slack conventions with their own notices and stay in src/slack.
const stop = defineCommand({
  name: "stop",
  aliases: ["cancel"],
  summary: "Stop this session's running and queued work, and its loop.",
  control: true,
  may: "participant",
  intakes: INGEST,
  help: { "platform-ingest": "/stop (or /cancel)" },
  parse: noArguments,
  run: (context, _args, emit) => stopSession(context, emit, false),
});

const clear = defineCommand({
  name: "clear",
  summary: "Stop this session's work and start a fresh session on the next message.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: { "slack-pipeline": "• `/clear` — start a fresh session in this thread", "platform-ingest": "/clear" },
  parse: noArguments,
  run: (context, _args, emit) => stopSession(context, emit, true),
});

// The three runtime commands share one grammar on every chat system (runtime-commands.ts):
// without the word `channel` they are about this session's pin, with it about the conversation's
// default, and without a value they show what applies and the choices. Any participant may change
// either (the settings layer's rule for the runtime settings, src/gateway/settings/runtime.ts).
//
// Slack answers a BARE /model with its wizard (scope → harness → license → model → effort), which
// is Slack rendering: there the command only says so (`nativeRuntimePicker`). Text after the
// name is the grammar on every chat system; a chat system's own card or dialog for a bare
// `/model` is that system's rendering and calls back in with the text it stands for.
const model = defineCommand({
  name: "model",
  summary: "Show or choose the harness and model this session, or with `channel` the conversation, runs on.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/model` — choose channel/thread scope, an enabled engine, model, and effort (access policy is set in Settings); `/model [channel] [harness] [model|default]` sets it by typing: this thread's pin, or with `channel` the conversation's default",
    "platform-ingest": "/model [channel] [harness] [model|default]",
  },
  parse: rest,
  run: async (ctx, arg, emit) => {
    if (ctx.nativeRuntimePicker && !arg) { await emit({ kind: "model-picker" }); return; }
    await runRuntimeCommand("model", ctx, ctx.lane ?? null, arg, emit);
  },
});

const license = defineCommand({
  name: "license",
  summary: "Show or choose which licenses of its harness this session, or with `channel` the conversation, runs on.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/license [channel] [any|name[, name…]|default]` — where a harness has several licenses: show them, or choose the one this thread (with `channel`: the conversation) runs on and the ones to move to when it fails",
    "platform-ingest": "/license [channel] [any|name[, name…]|default]",
  },
  parse: rest,
  run: (ctx, arg, emit) => runRuntimeCommand("license", ctx, ctx.lane ?? null, arg, emit),
});

const effort = defineCommand({
  name: "effort",
  summary: "Show or choose the reasoning effort of this session, or with `channel` of the conversation.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/effort [channel] [level|default]` — show or change the reasoning effort of this thread, or with `channel` of the conversation",
    "platform-ingest": "/effort [channel] [level|default]",
  },
  parse: rest,
  run: (ctx, arg, emit) => runRuntimeCommand("effort", ctx, ctx.lane ?? null, arg, emit),
});

// The approved-harness feature words its own answers (gateway/approved-harnesses.js): showing the
// list is open to any participant, changing it is checked there against the admin flag.
const HARNESSES_SOURCE = { "slack-pipeline": "slack-command", "platform-ingest": "chat-command" } as const;
const harnesses = defineCommand({
  name: "harnesses",
  summary: "Which harnesses and licenses this conversation may run on; an admin changes it.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/harnesses` — which harnesses and licenses this channel may run on; an admin sets it with `/harnesses all` or `/harnesses harness:claude, <license name>` (Enterprise)",
    "platform-ingest": "/harnesses [all|entry[, entry…]] (what this conversation may run on; admins change it)",
  },
  parse: rest,
  run: async (ctx, arg, emit) => {
    const answered = await dispatchChatFeature({ kind: "harnesses", arg, meta: ctx.meta, slug: ctx.slug, channelId: String(ctx.meta.channelId || ctx.channelId),
      actor: ctx.actor, source: HARNESSES_SOURCE[ctx.intake], isAdmin: ctx.isAdmin }, (text) => emit({ kind: "said", text }));
    return answered ? undefined : "pass";
  },
});

// `/resume` reads and changes which engine session this session continues (session-commands.ts).
// Any participant may: the author's own access level decides which session stores are searched.
const resume = defineCommand({
  name: "resume",
  summary: "Print the terminal command that reopens this session, or continue an existing local session here.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/resume` — terminal command to open this thread's session locally; `/resume <command or session id>` continues an existing session from this channel's folder in this thread",
    "platform-ingest": "/resume [command or session id]",
  },
  parse: rest,
  run: (ctx, arg, emit) => runResumeCommand(ctx, ctx.lane ?? null, arg, emit),
});

// `/menu`: the reply menu (gateway/reply-menu.ts) on its own, for this session and the person who
// asked. What follows the name is ignored, as Slack always did.
const menu = defineCommand({
  name: "menu",
  summary: "Show this session's reply menu: Files, Variables, Settings, Dashboard and Call.",
  control: true,
  may: "participant",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/menu` — show only the Files, Variables, and Settings buttons; use `@agent /menu` inside a channel thread",
    "platform-ingest": "/menu",
  },
  parse: noArguments,
  run: async (_ctx, _args, emit) => { await emit({ kind: "menu" }); },
});

// `/delete` (delete-command.ts): organization admins only, irreversible. What follows the name is
// ignored — the thread is the triggering message's, never one the text names.
const deleteThread = defineCommand({
  name: "delete",
  summary: "Delete this thread's messages and, where only mine can go, reset its session (admins; irreversible).",
  control: true,
  may: "admin",
  intakes: BOTH,
  help: {
    "slack-pipeline": "• `/delete` — delete this thread's messages (admin; irreversible—everyone's if an admin user token is set in Settings, otherwise mine only)",
    "platform-ingest": "/delete (admins: remove my messages in this session and reset it)",
  },
  parse: noArguments,
  run: (ctx, _args, emit) => runDeleteCommand(ctx, ctx.lane ?? null, emit),
});

// `/clean [off|message]`: read from the request itself, after the message's own directives, so
// `@agent codex /clean …` and `/clean` with files attached work as they always did on Slack.
// Organization admins only, in every form and on every intake, DMs included: a non-admin's
// `/clean <message>` is refused whole (the registry's not-allowed reply) and runs no turn. A
// session an admin made clean stays clean for everyone's later messages (session-commands.ts).
const clean = defineCommand({
  name: "clean",
  summary: "Run this session bare: no connections, skills or gateway context; `/clean off` reverts (admins).",
  control: false,
  may: "admin",
  intakes: BOTH,
  message: { match: cleanArgument },
  help: {
    "slack-pipeline": "• `/clean <message>` — run this thread bare (admin): no MCP servers, skills or gateway context, just the base model and your message; `/clean off` reverts",
    "platform-ingest": "/clean [off] [message] (admins: run this session bare)",
  },
  parse: rest,
  run: (ctx, arg, emit) => runCleanCommand(ctx, arg, emit),
});

// Declaration order is the order /help lists them in.
// The settings definitions' typed commands (/mode, /auto, /lean, /network, /workdir, /folders,
// /drive, the three /agent-… commands and /vpn) follow, generated once.
export const COMMANDS = createCommandRegistry([help, status, tasks, context, compact, loop, btw, ...workCommands, stop, clear, model, license, effort, harnesses, resume, menu, deleteThread, clean, ...settingCommands()]);

// Slack recognizes a typed command by its name from SLACK_PIPELINE_COMMAND_NAMES
// (command-names.ts), without loading this file. The two must say the same, or a command served
// on Slack would reach the model as a prompt (as a typed `/license` once did).
{
  // A message-stage command is read from the request, not by its name: Slack's reader leaves it as text.
  const declared = COMMANDS.commands.filter((command) => command.intakes.includes("slack-pipeline") && !command.message).flatMap((command) => [command.name, ...(command.aliases || [])]);
  const missing = declared.filter((name) => !SLACK_PIPELINE_COMMAND_NAMES.includes(name));
  const extra = SLACK_PIPELINE_COMMAND_NAMES.filter((name) => !declared.includes(name));
  if (missing.length || extra.length) {
    throw new Error(`SLACK_PIPELINE_COMMAND_NAMES (src/gateway/command-names.ts) and the commands served on Slack's pipeline differ: ${[...missing.map((name) => `/${name} is missing`), ...extra.map((name) => `/${name} is not served there`)].join(", ")}.`);
  }
}
