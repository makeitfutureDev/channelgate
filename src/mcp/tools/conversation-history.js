// conversation_history: read earlier messages of THIS conversation on any chat system whose
// connector can (Slack through the bot token, Google Chat, and Teams through Graph), and
// conversation_download_file for a file posted on one of them (Slack by file id, Google Chat
// media.download, Teams SharePoint). Offered wherever the chat system's connector has the method,
// never by comparing the chat system's name. Hard-scoped: the conversation is the signed run
// context's, never an argument, and a thread or file argument must belong to it. Safe without a
// per-user login: the requester is a member here and the app is too, so it exposes nothing they
// could not already scroll to — and an app-authenticated read never returns private messages.
import { z } from "zod";
import { platformOfConversation } from "../../platforms/ids.js";
import { liveConnector } from "../../platforms/live.js";
import { platformOr } from "../../platforms/registry.js";
import { saveInboundAttachments } from "../../platforms/attachments.js";
import { audience } from "../tool-audience.ts";
import { formatBytes as formatSize } from "../../util/bounded-bytes.js";

// The connector a conversation's history and file tools use: the live one, or the chat system's
// methods that need no connected transport (`standaloneConnector`, Slack's bot-token reads), for
// a tool server that runs where no transport is connected (the stdio child of a host run).
export function conversationConnector(platform) {
  return liveConnector(platform) || platformOr(platform).standaloneConnector?.() || null;
}

const MAX_TEXT = 2_000;

// A run's thread key is its SESSION key: a background agent appends `::agent-<id>`, a schedule
// uses a synthetic key. Only the real thread part may reach the platform, or nothing.
export function currentThreadFor(connector, threadKey) {
  const base = String(threadKey || "").split("::")[0];
  return connector?.threadFor?.(base) || "";
}

// `messageIds` names the message under each file, for surfaces whose files are fetched by message.
export function formatHistoryRows(rows, { showThreads = false, messageIds = false } = {}) {
  const clean = (value) => String(value || "").replace(/\s+/g, " ").replace(/[[\]]/g, "").trim();
  return rows.map((m) => {
    const when = m.createTime ? new Date(m.createTime).toISOString().replace("T", " ").slice(0, 16) : "";
    let body = String(m.text || "");
    if (body.length > MAX_TEXT) body = `${body.slice(0, MAX_TEXT)}… [${body.length - MAX_TEXT} more characters]`;
    // A file's id and size, when the chat system reports them (Slack fetches a file by its id).
    const files = (m.attachments || []).map((a) => {
      const details = [a.id ? `id ${clean(a.id)}` : "", a.type ? clean(a.type) : "", Number.isFinite(a.size) ? `${a.size} bytes` : ""].filter(Boolean);
      return `[file: ${clean(a.name) || "unnamed"}${details.length ? ` · ${details.join(" · ")}` : ""}]`;
    });
    const replies = m.replies ? `${m.replies} repl${m.replies === 1 ? "y" : "ies"}, ` : "";
    const thread = showThreads && m.thread ? ` (${replies}thread ${m.thread})` : "";
    const message = messageIds && files.length && m.id ? ` (message ${clean(m.id)}${m.thread && m.thread !== m.id ? `, thread ${clean(m.thread)}` : ""})` : "";
    return `[${when}] ${clean(m.sender)}: ${body}${files.length ? `\n${files.join("\n")}${message}` : ""}${thread}`;
  }).join("\n");
}

export function register(server, ctx) {
  const { channelId, text } = ctx;
  const platform = platformOfConversation(channelId);
  if (!platform) return;
  const connector = conversationConnector(platform);
  if (typeof connector?.readHistory !== "function") return;
  const adapter = platformOr(platform);
  const label = adapter.label;
  // Where every message reaches the app, the current thread is already in a turn's context; where
  // only the messages addressed to it do, the history is how it catches up.
  const reach = adapter.capabilities.seesUnmentionedMessages
    ? "The thread you're replying in is usually already in your context; read it for its files or older messages, and read the whole conversation for 'catch me up' / 'summarize this'. "
    : "You only receive the messages addressed to you, so when you are mentioned in the middle of a thread, or asked to 'catch up' / 'summarize this', read the history first. ";

  server.registerTool(
    "conversation_history",
    audience("everyone", {
      description:
        `Reads only THIS ${label} conversation (the one you're replying in), never another one: asked to read another ` +
        "conversation, say so in your answer whatever else you try, and never blame the Network switch or a permission " +
        "no tool reported. " +
        `Reads earlier messages as the app (its bot token or app credentials, never a person's account). ${reach}` +
        "`thread`: \"current\" for the thread you're replying in, a thread id from an earlier result, or omit it for the " +
        "whole conversation. `limit` defaults to 30 (max 200; one page of the conversation, not an archive; a chat " +
        "system may serve fewer for the whole conversation). A thread read gives its first message, " +
        "then the earliest replies. Returns " +
        "messages oldest→newest with author, time, safe file metadata (never a private download URL) and, for the whole " +
        "conversation, each message's thread. Scoped to this conversation only: it can't read other conversations (use " +
        `the ${label} toolkit in Composio for a search across conversations); private messages are never included.`,
      inputSchema: {
        thread: z.string().optional().describe('"current", a thread id from an earlier result, or omit for the whole conversation.'),
        limit: z.number().optional(),
      },
    }),
    async ({ thread, limit }) => {
      try {
        if (ctx.requireChannelAccess && !await ctx.requireChannelAccess()) return text("You are no longer allowed to use this conversation.");
        const live = conversationConnector(platform);
        if (typeof live?.readHistory !== "function" || live.ready?.() === false) return text(`${label} is not connected right now; try again later.`);
        let threadKey = "";
        if (thread === "current") {
          threadKey = currentThreadFor(live, ctx.threadKey);
          if (!threadKey) return text("This reply is not in a thread; omit `thread` to read the conversation.");
        } else if (thread) {
          threadKey = String(thread).trim();
        }
        const rows = await live.readHistory({ conversationId: channelId, threadKey, limit: limit || 30 });
        if (!rows.length) return text(threadKey ? "No messages in that thread." : "No recent messages in this conversation.");
        return text(formatHistoryRows(rows, { showThreads: !threadKey, messageIds: typeof live.historyFile === "function" }));
      } catch (error) {
        return text(`Couldn't read this conversation: ${String(error?.message || "failed").replace(/\s+/g, " ").trim()}`);
      }
    },
  );

  // A file posted on an earlier message (before you were mentioned, or on another message of the
  // thread) never reached a run. Fetch it from THIS conversation only into the current thread's
  // uploads/ folder: through the same bounded, no-follow writer as intake, or — for a chat system
  // whose files have a stable id (Slack) — through the connector's own `save`, which reuses a file
  // already in the folder.
  if (typeof connector.historyFile !== "function") return;
  server.registerTool(
    "conversation_download_file",
    audience("everyone", {
      description:
        `Download a file that was posted on an earlier message of THIS ${label} conversation (the thread's first message, ` +
        "a file shared before you were mentioned) into this thread's uploads/ folder and return its local path. Pass what " +
        "a conversation_history result shows with the file: its `file` id when one is shown (or a pasted file link), " +
        "otherwise the `message` id, the `thread` id when the message is a reply, and the `file` name when the message " +
        "has several. Scoped to this conversation: a file not posted here is refused, and so is one the app cannot reach " +
        "(a Google Drive share in Google Chat, a Teams file outside the SharePoint drives the administrator allowed), with " +
        "the reason. A file already in this thread's uploads/ folder is reused without downloading again. Files up to the attachment cap (500 MB); you get a local path, never a private URL or a token.",
      inputSchema: {
        file: z.string().optional().describe("The file id shown in conversation_history (or a pasted file link), or the file's name when the message has several."),
        message: z.string().optional().describe("The message id shown under the file in conversation_history, when one is shown."),
        thread: z.string().optional().describe("The thread id shown with a reply's file, if any."),
      },
    }),
    async ({ file, message, thread }) => {
      try {
        if (ctx.requireChannelAccess && !await ctx.requireChannelAccess()) return text("You are no longer allowed to use this conversation.");
        const live = conversationConnector(platform);
        if (typeof live?.historyFile !== "function" || live.ready?.() === false) return text(`${label} is not connected right now; try again later.`);
        if (!ctx.slug) return text("No conversation folder here.");
        if (!String(file || "").trim() && !String(message || "").trim()) return text("Name the file: pass the `file` id or the `message` id shown with it in a conversation_history result.");
        const found = await live.historyFile({ conversationId: channelId, message: message || "", thread: thread || "", file: file || "" });
        const meta = await ctx.loadMeta?.();
        const threadKey = String(ctx.threadKey || "").split("::")[0];
        if (typeof found?.save === "function") {
          const saved = await found.save({ slug: ctx.slug, meta: meta || {}, threadKey: ctx.threadKey || "" });
          if (saved.skipped) return text(`Couldn't download ${saved.name || found.name}: ${saved.skipped}. Do NOT pretend to have seen it — tell the user this reason verbatim.`);
          const kind = saved.mimetype ? ` (${saved.mimetype})` : "";
          return text(`${saved.reused ? "Already in the folder" : "Downloaded"}: ${saved.path}${kind}, ${formatSize(saved.bytes)}. ` +
            "Read it with your Read tool (images render visually; for video, follow gateway-usage/references/video-understanding.md).");
        }
        const saved = await saveInboundAttachments({ platform, threadKey, attachments: [found] }, { slug: ctx.slug, meta: meta || {} });
        if (!saved.paths.length) {
          return text(`Couldn't download ${saved.skipped[0] || found.name}. Do NOT pretend to have seen it — tell the user this reason verbatim.`);
        }
        return text(`Downloaded: ${saved.paths[0]}. Read it with your Read tool (images render visually; for video, follow gateway-usage/references/video-understanding.md).`);
      } catch (error) {
        return text(`Couldn't download that file: ${String(error?.message || "failed").replace(/\s+/g, " ").trim()}`);
      }
    },
  );
}
