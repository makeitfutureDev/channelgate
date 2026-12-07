// share_file: send a workspace file into THIS conversation, on every chat system that can. Two
// shapes, each declared by the chat system, never by its name: where the adapter offers the file
// explorer's native card controls (Adaptive Cards or Cards v2 — Teams, Google Chat), private file
// controls the requester opens; where it uploads files (`fileUpload`, and a
// connector with `shareFile` — Slack), the file itself, uploaded into the thread by the app.
import { z } from "zod";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from '../../platforms/registry.js';
import { MAX_FILE_UPLOAD_BYTES } from "../../gateway/channel-files.ts";
import { audience } from "../tool-audience.ts";
import { conversationConnector } from "./conversation-history.js";
import { postThreadKey } from "./chat-replies.ts";

export function register(server, ctx) {
  const { channelId, slug, createdBy, text } = ctx;
  const platform = platformOfConversation(channelId);
  const adapter = platformOr(platform);
  const controls = ['adaptive-cards', 'cards-v2'].includes(adapter.capabilities.richCards);
  const uploads = !controls && adapter.capabilities.fileUpload === true && typeof conversationConnector(platform)?.shareFile === "function";
  if (!controls && !uploads) return;
  const limit = `${Math.round(MAX_FILE_UPLOAD_BYTES / 1024 / 1024)} MB`;
  const description = controls
    ? `Send a workspace file into THIS ${adapter.label} conversation as native private file controls. ` +
      "The requester can preview text and download the complete file from these controls. " +
      "Use when asked to send or attach a file here. No Composio account or public file link is needed. " +
      "Not for a recipient outside this conversation who needs a link to open: that is `add_credential` with type `public_link`, purpose `share`. " +
      "Requires the gateway Public URL for authenticated browser downloads. Does not upload to OneDrive."
    : `Share a FILE from this conversation's working folder into THIS ${adapter.label} thread as a real ${adapter.label} file, posted ` +
      "by the app with its bot token. Use it whenever the user asks for a file here — 'send it', 'share the file', 'attach the " +
      "PDF', 'trimite fișierul' — for ANY type: PDF, DOCX, XLSX, PPTX, ZIP, images, HTML, Markdown. The bytes are sent " +
      "unchanged, so nothing passes through your context. `path` is relative to the working folder (the same path you would " +
      `name in inline code); \`comment\` is an optional message posted with it. Limit ${limit}. Only files inside this ` +
      "conversation's folder qualify: not the operator home, not through a symlink. Prefer this over a Composio upload for this " +
      "thread — no account choice is needed. After it succeeds, reply with one line; do not paste the content. " +
      "NOT for a recipient outside this conversation: when the person asks for a download link to pass on (to a client, a " +
      "supplier, anyone who is not here), posting the file in this thread does not help them — use `add_credential` with type " +
      "`public_link`, purpose `share`.";
  server.registerTool(
    "share_file",
    audience("everyone", {
      description,
      inputSchema: controls
        ? { path: z.string().describe("File path relative to this conversation's working folder.") }
        : {
          path: z.string().min(1).describe("File path relative to this conversation's working folder."),
          comment: z.string().max(3000).optional().describe("Optional message posted with the file."),
        },
    }),
    async ({ path: relative, comment = "" }) => {
      try {
        if (ctx.requireChannelAccess && !await ctx.requireChannelAccess()) return text("You are no longer allowed to use this workspace.");
        const connector = conversationConnector(platform);
        // The run's thread (a scheduled run's signed delivery thread), never an argument.
        const threadKey = postThreadKey(ctx, adapter);
        if (!connector?.shareFile || connector.ready?.() === false) return text(`${adapter.label} file delivery is unavailable; reconnect it and try again.`);
        if (controls) {
          await connector.shareFile({ channelId, slug, authorId: createdBy, threadKey, relative });
          return text(`Posted Open file controls in this ${adapter.label} conversation. Use them to preview and download the complete file. No public link was created.`);
        }
        const shared = await connector.shareFile({ channelId, slug, authorId: createdBy, threadKey, relative, comment });
        return text(
          `✅ Shared \`${shared.name}\` ${shared.inThread ? "in this thread" : "in the conversation"}${shared.permalink ? ` (${shared.permalink})` : ""}. ` +
          `It's a ${adapter.label} file — don't also paste its content or re-send it through Composio.`,
        );
      } catch (error) {
        const reason = String(error?.message || "failed").replace(/\s+/g, " ").trim();
        return text(error?.refused ? `Sharing refused: ${reason}` : `Couldn't share the file: ${reason}`);
      }
    },
  );
}
