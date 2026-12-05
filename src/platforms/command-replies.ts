// How the surfaces behind the shared ingest (Microsoft Teams, Google Chat) word the answers of
// the registry's commands (src/gateway/commands.ts). The command decides what happened; this
// only says it. Null: nothing to say.
import type { CommandReply } from "../gateway/commands.ts";
import { loopStopNotice } from "../gateway/loops.js";

export function sessionCommandReplyText(reply: CommandReply): string | null {
  switch (reply.kind) {
    case "context": {
      const c = reply.figure;
      if (!c) return "No context figure for this session yet. Send a request first; the figure is kept until the gateway restarts.";
      const share = c.window ? `${c.percent}% of ${c.window.toLocaleString("en-US")}` : "window not reported by the harness";
      return `🧠 Context: ~${c.input.toLocaleString("en-US")} tokens (${share})${c.model ? ` · model ${c.model}` : ""}. Use /compact on Claude Code to shrink it, or /clear to start fresh.`;
    }
    case "status":
      return `Harness: ${reply.selection}; model: ${reply.model || "engine default"}; effort: ${reply.effort || "engine default"}. ${reply.jobs ? `${reply.jobs} active/queued request(s).` : "Idle."}`;
    case "stopped":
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
    default: {
      const unhandled: never = reply;
      return unhandled;
    }
  }
}
