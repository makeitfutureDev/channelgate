// How Slack words the answers of the registry's commands (src/gateway/commands.ts). The command
// decides what happened; this only says it. Null: nothing to say in a Slack thread.
import { engineLabel } from "../engines/registry.js";
import type { CommandReply } from "../gateway/commands.ts";
import { loopStopNotice } from "../gateway/loops.js";
import { conversationDefaultSavedText, licenseScopeWordText, loopLines, sessionCommandReplyText, whileWorkingText } from "../platforms/command-replies.ts";
import { slackHelpText } from "./help.js";

// Slack reads `<…>` and `&` in a message as markup. The wording shared with the other chat
// systems names placeholders in angle brackets ("/license <name, id or number>") and a license by
// the label an administrator typed, so both are sent as the characters they are.
const literal = (text: string | null): string | null => (text === null ? null : text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
/**
 * The same three characters on the way in: Slack delivers what a person typed with `&`, `<` and
 * `>` as entities. A command's argument is read as the characters that were typed, so a license
 * an administrator labelled "R&D" is found by its name, as on every other chat system.
 */
export const typedText = (text: string): string => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const whose = (mine: boolean): string => mine ? "yours" : "including another person’s";
const requests = (count: number): string => `${count} request${count === 1 ? "" : "s"}`;

export function slackCommandReplyText(reply: CommandReply): string | null {
  switch (reply.kind) {
    case "context": {
      const c = reply.figure;
      if (!c) return "No activity in this thread yet — send a message first.";
      return `🧠 Context: ~${c.input.toLocaleString()} tokens (${c.window ? `${c.percent}% of ${c.window.toLocaleString()}` : "window not reported by the harness"})${c.model ? ` · model ${c.model}` : ""}`;
    }
    case "cleared": {
      const stoppedNote = reply.stoppedWork ? "stopped the in-flight run and " : "";
      const questionNote = reply.questionsCancelled ? " Pending questions were cancelled too." : "";
      const loopNote = reply.loops ? " The thread's loop was stopped too." : "";
      return `🧹 Cleared — ${stoppedNote}this thread will start a fresh session on your next message.${loopNote}${questionNote}`;
    }
    case "not-allowed":
      return `Only admins can use \`/${reply.command}\`.`;
    case "help":
      return slackHelpText([...reply.commands]);
    case "said":
      return reply.text;
    case "compact-unsupported":
      return `${engineLabel(reply.engine)} doesn't support \`/compact\` — use \`/clear\` to start fresh, or open a new thread.`;
    case "tasks": {
      const lines = ["*Pending tasks in this thread*"];
      lines.push(reply.running.requests
        ? `▶️ Running: ${requests(reply.running.requests)} (${whose(reply.running.mine)}).`
        : reply.running.loopTicks ? "▶️ Running: a loop tick." : "▶️ Running: nothing.");
      lines.push(reply.queued.count ? `⏳ Queued: ${requests(reply.queued.count)} (${whose(reply.queued.mine)}).` : "⏳ Queued: nothing.");
      const loops = loopLines(reply.loops, reply.viewer);
      lines.push(...(loops.length ? loops : ["🔁 Loop: none."]));
      lines.push("Controls: `stop` (after my mention in a channel) or 🛑 stops this thread’s running and queued work and its loop; `/loop stop` ends only the loop; `/status` at conversation top level lists background jobs and schedules. Anyone who may talk here may stop the thread’s work, whoever asked for it.");
      return lines.join("\n");
    }
    case "loops": {
      const lines = loopLines(reply.loops, reply.viewer);
      return lines.length
        ? `${lines.join("\n")}\nEnd it with \`/loop stop\` in this thread (after my mention in a channel); \`stop\` also ends it, with the thread’s other work.`
        : "No loop is running in this thread. On Claude Code, ask for one in plain words (`keep checking the deploy every 5 minutes until it finishes`) or with `/loop 5m <task>`; each loop has a finite tick budget. Codex cannot pace a loop, so ask it for a schedule instead.";
    }
    case "loops-stopped":
      return reply.ticks === null ? "No loop is running in this thread." : loopStopNotice(reply.ticks);
    // The typed runtime commands (/model, /license, /effort). A session is a thread here.
    case "model-saved":
      return literal(`Thread harness: ${reply.selection}; model: ${reply.model || "inherited default"}.${whileWorkingText(reply.working, "thread")}`);
    case "license-saved":
      return literal(`${reply.inherited ? `Thread license: inherited default (${reply.selection}).` : `Thread license: ${reply.selection}.`}${whileWorkingText(reply.working, "thread")}`);
    case "effort-saved":
      return `Thread effort: ${reply.effort || "inherited default"}.${whileWorkingText(reply.working, "thread")}`;
    case "model-default-saved":
    case "license-default-saved":
    case "effort-default-saved":
      return literal(conversationDefaultSavedText(reply, "thread"));
    case "license-scope-word":
      return literal(licenseScopeWordText(reply.license, "one thread"));
    // A native slash command typed at the top of a conversation has no thread to change.
    case "runtime-needs-session": {
      const form = { model: "[harness] [model|default]", license: "[any|name[, name…]|default]", effort: "[level|default]" }[reply.command];
      return `Use \`/${reply.command} channel ${form}\` to change this conversation’s default. To change one thread, send \`@agent /${reply.command} ${form}\` inside that thread.`;
    }
    case "resume-working":
      return "This thread is mid-run — `stop` it first, then `/resume`.";
    case "resume-clean-session":
      return "This thread is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here.";
    // Slack posts its own menu card (slack/menu.js).
    case "menu":
      return null;
    case "clean-on":
      return "🧼 This thread is now *clean* — a fresh session with no MCP servers, skills, or gateway context; just the base model + your message. Send the message (or `/clean off` to revert).";
    case "clean-off":
      return "✅ Clean mode is *off* for this thread — the next message starts a fresh session with the channel's normal tools again.";
    case "delete-outside-thread":
      return "`/delete` works inside a thread — run it as a reply in the thread you want wiped.";
    case "delete-working":
      return "This thread is mid-run — `stop` it first, then `/delete`.";
    case "delete-failed":
      return `Couldn't delete this thread: ${reply.error}`;
    // A successful delete is silent on Slack: never repopulate the thread or post a summary.
    case "delete-started":
    case "deleted":
      return null;
    // Nothing in these names a session: they read as on every chat system.
    case "model":
    case "model-usage":
    case "harness-unlicensed":
    case "license":
    case "license-single":
    case "license-unknown":
    case "effort":
    case "effort-unknown":
    case "model-default":
    case "model-default-usage":
    case "license-default":
    case "effort-default":
      return literal(sessionCommandReplyText(reply));
    // A Slack thread clears without waiting for its work to end, so it has no interim notice.
    case "clearing":
    // A bare /model is Slack's wizard: the surface opens it, there is no text.
    case "model-picker":
    // Answers of commands Slack does not serve from the registry.
    case "clear-in-progress":
    case "stopped":
    case "status":
      return null;
    default: {
      const unhandled: never = reply;
      return unhandled;
    }
  }
}
