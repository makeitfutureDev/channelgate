// How the surfaces behind the shared ingest (Microsoft Teams, Google Chat) word the answers of
// the registry's commands (src/gateway/commands.ts). The command decides what happened; this
// only says it. Null: nothing to say.
import { harnessLabel } from "../engines/license-state.js";
import { harnessOf } from "../engines/registry.js";
import type { CommandHelp, CommandReply, SessionKeeps } from "../gateway/commands.ts";
import { loopStopNotice } from "../gateway/loops.js";
import { ALREADY_FINISHED } from "../gateway/thread-turn-queue.ts";
import { harnessListText, harnessesSupporting } from "../gateway/settings/runtime.ts";
import { sessionFollowedText } from "../gateway/settings/wording.ts";
import type { LoopRow } from "../gateway/session-work-commands.ts";
import { nextCronRun } from "../util/cron.js";
import { zonedStamp } from "../util/timezone.js";
import { licenseListText } from "./license-choice.js";

// How a saved /model reply starts. The native pickers that drive /model and then /effort read it
// to tell a saved selection from a refusal, so the wording lives in one place.
export const SESSION_RUNTIME_SAVED = "Session harness:";

// What a loop announcement tells people on surfaces without Slack's bare `stop` word.
export const LOOP_STOP_HINT = "End it with `/loop stop` in this session (mention me outside a personal chat); `/stop` also ends it.";

// The personal commands are answered on every chat system by gateway/chat-home.ts, outside the
// registry, so the line names them itself; everything else on it is the registry's.
const PERSONAL_COMMANDS = ["/home", "/pending", "/dashboard", "/call", "/automation", "/my"];

function deletedText(reply: Extract<CommandReply, { kind: "deleted" }>): string {
  const count = (n: number) => `${n} message${n === 1 ? "" : "s"}`;
  const removed = reply.othersKept ? `🗑️ Removed ${count(reply.deleted)} of mine from this session` : `🗑️ Removed ${count(reply.deleted)} from this thread`;
  const left = reply.left ? `; ${count(reply.left)} could not be removed` : "";
  const others = reply.othersKept ? ` ${reply.chatSystem} does not let me remove other people's messages, so theirs stay; a removed message may leave a "deleted" marker.` : "";
  const reset = reply.sessionReset ? " The session was reset: my next answer here starts fresh." : "";
  return `${removed}${left}.${others}${reset}`;
}

// The one-line command list: the answer to `/help` where no chat system's own guide took it.
// Every command the registry serves here is on it, in the registry's order, in the form its
// declaration gives; one without a form is listed by its name.
export function commandHelpLine(commands: readonly CommandHelp[]): string {
  const listed = commands.map((command) => command.line || `/${command.name}`);
  const first = listed.findIndex((line) => line === "/help");
  const order = first < 0 ? [...PERSONAL_COMMANDS, ...listed] : [...listed.slice(0, first + 1), ...PERSONAL_COMMANDS, ...listed.slice(first + 1)];
  return `Commands: ${order.join(", ")}. In a group chat, quote the message or bot reply to control its session and include the bot mention. A new unquoted group message starts a new session.`;
}

function nextTick(row: LoopRow): string {
  if (row.enabled === false) return "paused";
  const at = row.cron ? nextCronRun(row.cron) : row.runAt ? new Date(row.runAt) : null;
  return at && Number.isFinite(at.getTime()) ? zonedStamp(at) : "not scheduled";
}

function preview(value: unknown, max = 140): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One line per pending loop of a session, as `/loop` and `/tasks` show it to `viewerId`. */
export function loopLines(rows: readonly LoopRow[], viewerId: string): string[] {
  return rows.map((row) => {
    const cadence = row.cron ? `every \`${row.cron}\`` : "self-paced";
    const left = Number.isFinite(Number(row.ticksRemaining)) ? `${Number(row.ticksRemaining)} tick${Number(row.ticksRemaining) === 1 ? "" : "s"} left` : "tick budget unknown";
    const owner = row.createdBy && row.createdBy === viewerId ? "started by you" : "started by another participant";
    const task = preview(row.loopReason || row.description || row.prompt);
    return `🔁 Loop (${cadence}): next tick ${nextTick(row)} · ${left} · ${owner}${task ? ` — “${task}”` : ""}.`;
  });
}

// The typed form of each runtime command for the conversation's default.
const DEFAULT_USAGE = {
  model: "/model channel [harness] [model|default]",
  license: "/license channel [any|name[, name…]|default]",
  effort: "/effort channel [level|default]",
} as const;

/**
 * What the session a conversation default was changed from still runs on of its own, as the
 * sentence that follows the answer ("" when the new default reaches it). `session` is the
 * surface's word for a session (Slack: thread).
 */
export function sessionKeepsText(keeps: readonly SessionKeeps[], session = "session"): string {
  if (!keeps.length) return "";
  const kept = keeps.map((item) => `${item.setting} ${item.value} (${item.why === "pin" ? "its own pin" : "where it started"})`);
  return ` This ${session} still runs on ${kept.join(" and ")}: send the command again without \`channel\` to change this ${session} too.`;
}

/**
 * The sentence after a change that was saved while its session had work ("" otherwise): a change
 * is never refused for that. `session` is the surface's word for a session (Slack: thread).
 */
export function whileWorkingText(working: boolean | undefined, session = "session"): string {
  return working ? ` This ${session} is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.` : "";
}

type DefaultSaved = Extract<CommandReply, { kind: "model-default-saved" | "license-default-saved" | "effort-default-saved" }>;
/** A saved conversation default, in the words every chat system uses for it. */
export function conversationDefaultSavedText(reply: DefaultSaved, session = "session"): string {
  // What the change did to the session it was typed in (the layer's words), then what that
  // session still holds of its own.
  // Last, when that session was working: the request that is running finishes on what it started with.
  const keeps = `${reply.session ? ` ${sessionFollowedText(reply.session, session)}` : ""}${sessionKeepsText(reply.keeps, session)}${whileWorkingText(reply.working, session)}`;
  if (reply.kind === "model-default-saved") return `Conversation default harness: ${reply.selection}; model: ${reply.model || "inherited default"}.${keeps}`;
  if (reply.kind === "license-default-saved") return `${reply.inherited ? `Conversation default license: inherited default (${reply.selection}).` : `Conversation default license: ${reply.selection}.`}${keeps}`;
  return `Conversation default effort: ${reply.effort || "inherited default"}.${keeps}`;
}

/**
 * The answer to `/license` followed by a license's whole name that begins with the scope word:
 * nothing was changed, and the license is named by its id for either scope.
 */
export function licenseScopeWordText(license: { id: string; label: string }, session = "this session"): string {
  return `“${license.label}” is the name of a license here, and the word \`channel\` first means the conversation’s default, so nothing was changed. `
    + `Name that license by its id: /license ${license.id} for ${session}, /license channel ${license.id} for the conversation’s default.`;
}

// What shrinks a full context: /compact on the harnesses whose adapters declare it, /clear anywhere.
function compactHint(): string {
  const compacts = harnessesSupporting("compact");
  return compacts.length ? `Use /compact on ${harnessListText(compacts)} to shrink it, or /clear to start fresh.` : "Use /clear to start fresh.";
}

const NO_LOOP = "No loop is running in this session. On Claude Code, ask for one in plain words (`keep checking the deploy every 5 minutes until it finishes`) or with `/loop 5m <task>`; each loop has a finite tick budget. Codex cannot pace a loop, so ask it for a schedule instead.";
const whose = (mine: boolean): string => mine ? "yours" : "including another person’s";
const requests = (count: number): string => `${count} request${count === 1 ? "" : "s"}`;

export function sessionCommandReplyText(reply: CommandReply): string | null {
  switch (reply.kind) {
    case "context": {
      const c = reply.figure;
      if (!c) return "No context figure for this session yet. Send a request first; the figure is kept until the gateway restarts.";
      const share = c.window ? `${c.percent}% of ${c.window.toLocaleString("en-US")}` : "window not reported by the harness";
      return `🧠 Context: ~${c.input.toLocaleString("en-US")} tokens (${share})${c.model ? ` · model ${c.model}` : ""}. ${compactHint()}`;
    }
    case "status":
      return `Harness: ${reply.selection}; model: ${reply.model || "engine default"}; effort: ${reply.effort || "engine default"}. ${reply.jobs ? `${reply.jobs} active/queued request(s).` : "Idle."}${reply.connections ? `\n${reply.connections}` : ""}`;
    case "stopped":
      // The running request had already finished: its answer is on its way, never "stopped".
      if (reply.finished) return `${ALREADY_FINISHED}${reply.work ? " Work waiting behind it was cancelled." : ""}${reply.loops ? ` ${loopStopNotice(reply.loops)}` : ""}${reply.questionsCancelled ? " Pending questions were cancelled too." : ""}`;
      if (reply.work) return `Stop requested for this session’s active and queued work.${reply.loops ? ` ${loopStopNotice(reply.loops)}` : ""}${reply.questionsCancelled ? " Pending questions were cancelled too." : ""}`;
      // Only a question form was waiting: say what was stopped rather than "no active work".
      if (reply.questionsCancelled) return `Pending questions were cancelled.${reply.loops ? ` ${loopStopNotice(reply.loops)}` : ""}`;
      return reply.loops ? loopStopNotice(reply.loops) : "No active work in this session.";
    case "clear-in-progress":
      return "This session is already being cleared.";
    case "clearing":
      return "Clearing this session; waiting for its active work to stop…";
    case "cleared":
      return `Session cleared. Your next message in this session starts fresh.${reply.loops ? " Its loop was stopped too." : ""}${reply.questionsCancelled ? " Pending questions were cancelled too." : ""}`;
    case "not-allowed":
      return `Only organization admins can use \`/${reply.command}\`.`;
    case "help":
      return commandHelpLine(reply.commands);
    case "said":
      return reply.text;
    case "tasks": {
      const lines = ["**Pending tasks in this session**"];
      if (reply.clearing) lines.push("🧹 This session is being cleared.");
      lines.push(reply.running.requests
        ? `▶️ Running: ${requests(reply.running.requests)} (${whose(reply.running.mine)}).`
        : reply.running.loopTicks ? "▶️ Running: a loop tick." : "▶️ Running: nothing.");
      lines.push(reply.queued.count ? `⏳ Queued: ${requests(reply.queued.count)} (${whose(reply.queued.mine)}).` : "⏳ Queued: nothing.");
      const loops = loopLines(reply.loops, reply.viewer);
      lines.push(...(loops.length ? loops : ["🔁 Loop: none."]));
      lines.push("Controls: `/stop` stops this session’s running and queued work and its loop; `/loop stop` ends only the loop; `/jobs` lists background jobs. Anyone who may talk here may stop the session’s work, whoever asked for it.");
      return lines.join("\n\n");
    }
    case "loops": {
      const lines = loopLines(reply.loops, reply.viewer);
      return lines.length ? `${lines.join("\n\n")}\n\n${LOOP_STOP_HINT}` : NO_LOOP;
    }
    case "loops-stopped":
      return reply.ticks === null ? "No loop is running in this session." : loopStopNotice(reply.ticks);
    case "compact-unsupported":
      return `${harnessLabel(harnessOf(reply.engine)) || "This harness"} doesn’t support /compact. Use /clear to start this session fresh.`;
    case "model":
      return `Harness: ${reply.selection}; model: ${reply.model || "engine default"}. Harnesses: ${reply.harnesses.map((item) => `${item.label} (${item.id})`).join(", ")}. Models: ${reply.models.join(", ")}.${reply.licenseStep ? " Licenses: /license." : ""}`;
    case "model-usage":
      return "Use /model [harness] [model|default] with a model belonging to that harness.";
    case "model-saved":
      return `${SESSION_RUNTIME_SAVED} ${reply.selection}; model: ${reply.model || "inherited default"}.${whileWorkingText(reply.working)}`;
    case "harness-unlicensed":
      return `${reply.harness} has no license this conversation can use.`;
    case "license":
      return reply.licenses
        ? `License selection: ${reply.selection}. ${reply.harness} licenses here: ${licenseListText(reply.licenses)}. Use /license any, /license <name, id or number>[, <more to move to when it fails>…], or /license default. When a license cannot answer, the turn moves to the next one.`
        : `License selection: ${reply.selection}. ${reply.harness} has a single license here, so there is nothing to choose.`;
    case "license-single":
      return `${reply.harness} has a single license here, so there is nothing to choose.`;
    case "license-unknown":
      return `${reply.problem} ${reply.harness} licenses here: ${licenseListText(reply.licenses)}.`;
    case "license-saved":
      return `${reply.inherited ? `Session license: inherited default (${reply.selection}).` : `Session license: ${reply.selection}.`}${whileWorkingText(reply.working)}`;
    case "effort":
      return `Effort: ${reply.effort || "engine default"}. Available: ${reply.available.join(", ")}.`;
    case "effort-unknown":
      return `Choose an effort from: ${reply.available.join(", ")}, default.`;
    case "effort-saved":
      return `Session effort: ${reply.effort || "inherited default"}.${whileWorkingText(reply.working)}`;
    // The same commands with the word `channel`: the conversation's default.
    case "model-default":
      return `Conversation default harness: ${reply.selection}; model: ${reply.model || "engine default"}. Harnesses: ${reply.harnesses.map((item) => `${item.label} (${item.id})`).join(", ")}. Models: ${reply.models.join(", ")}. Change it with ${DEFAULT_USAGE.model}.${reply.licenseStep ? " Licenses: /license channel." : ""}`;
    case "license-default":
      return reply.licenses
        ? `Conversation default license selection: ${reply.selection}. ${reply.harness} licenses here: ${licenseListText(reply.licenses)}. Use /license channel any, /license channel <name, id or number>[, <more to move to when it fails>…], or /license channel default. When a license cannot answer, the turn moves to the next one.`
        : `Conversation default license selection: ${reply.selection}. ${reply.harness} has a single license here, so there is nothing to choose.`;
    case "effort-default":
      return `Conversation default effort: ${reply.effort || "engine default"}. Available: ${reply.available.join(", ")}. Change it with ${DEFAULT_USAGE.effort}.`;
    case "model-default-usage":
      return `Use ${DEFAULT_USAGE.model} with a model belonging to that harness.`;
    case "license-scope-word":
      return licenseScopeWordText(reply.license);
    case "model-default-saved":
    case "license-default-saved":
    case "effort-default-saved":
      return conversationDefaultSavedText(reply);
    case "runtime-needs-session":
      return `Use ${DEFAULT_USAGE[reply.command]} to change this conversation’s default. Inside a session, the same command without \`channel\` changes that session.`;
    case "resume-working":
      return "This session is working — stop it first with `/stop`, then `/resume`.";
    case "resume-clean-session":
      return "This session is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here.";
    // The menu's own sentence names the buttons posted under it, from the same facts the menu is
    // drawn from (conversation-controls.js `replyWithMenu`, gateway/reply-menu.ts
    // replyMenuSentence); without a menu this is what a connection offers instead.
    case "menu":
      return "This connection cannot show the reply menu here. Type /files, /secrets, /settings or /dashboard instead.";
    case "clean-on":
      return "🧼 This session is now **clean** — a fresh session with no connections, skills or gateway context; just the base model and your message. Send the message (or `/clean off` to revert).";
    case "clean-off":
      return "✅ Clean mode is **off** for this session — the next message starts a fresh session with the conversation’s normal tools again.";
    // `/delete` (gateway/delete-command.ts). Where only the bot's own messages can go, the answer
    // says so every time, and that the session was reset.
    case "delete-outside-thread":
      return "`/delete` needs the session it is about: send it as a reply inside that thread, or, where the chat has no threads, quote one of the session's messages.";
    case "delete-working":
      return "This session is working — stop it first with `/stop`, then `/delete`.";
    case "delete-failed":
      return `I couldn't remove the messages of this session: ${reply.error}`;
    case "delete-started":
      return `🗑️ Removing ${reply.count} messages of mine from this session; this takes a moment.`;
    case "deleted":
      return deletedText(reply);
    // The typed grammar is the answer on these surfaces; a native picker is a chat system's own.
    case "model-picker":
      return null;
    default: {
      const unhandled: never = reply;
      return unhandled;
    }
  }
}
