// How Slack words the answers of the registry's commands (src/gateway/commands.ts). The command
// decides what happened; this only says it. Null: nothing to say in a Slack thread.
import type { CommandReply } from "../gateway/commands.ts";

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
    // A Slack thread clears without waiting for its work to end, so it has no interim notice.
    case "clearing":
    // Answers of commands the Slack pipeline does not serve.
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
