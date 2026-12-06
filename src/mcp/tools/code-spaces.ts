// Code channels on surfaces whose capability is `codeChannels: "space"` (Google Chat): the same
// gateway tool, `code_channel`, and the same three actions as Slack's native code channels
// (tools/code-channels.js), over an ordinary conversation the app creates for the task. The implementation lives on the surface's LIVE
// connector (`connector.codeChannels`, wired by its transport), so nothing here names a platform.
//
// `open` is a durable approval card the requester confirms (gateway-server.js); its
// precheck refuses BEFORE a card when the surface cannot open one (operator prerequisite off, the
// transport down), so nobody approves a request that would fail anyway.
import { z } from "zod";
import { platformOfConversation } from "../../platforms/ids.js";
import { capabilitiesFor, platformOr } from "../../platforms/registry.js";
import { liveConnector } from "../../platforms/live.js";
import { effectiveWorkDir } from "../../gateway/folders.js";
import { getChannelEntry } from "../../config/store.js";
import { isCodeChannelMeta, normalizeCodeChannelMode, sanitizeTask } from "../../gateway/code-channels.js";
import type { GoogleChatCodeSpaces } from "../../platforms/googlechat/code-spaces.ts";
import { actionTool } from "../tool-actions.ts";

type Json = Record<string, any>;
type TextResult = { content: { type: "text"; text: string }[] };
interface Context {
  channelId: string; slug: string; createdBy: string; threadKey: string;
  loadMeta: () => Promise<Json | null>;
  text: (message: string) => TextResult;
  codeSpaces?: GoogleChatCodeSpaces;
}

const MODE_HELP = "\"auto\" (default: a task branch in a git worktree when the folder is a repository, else the channel's own files), \"worktree\" or \"in_place\".";

const isSpaceKind = (channelId: string) => capabilitiesFor(platformOfConversation(channelId)).codeChannels === "space";

function surfaceOf(ctx: Pick<Context, "channelId" | "codeSpaces">): GoogleChatCodeSpaces | null {
  if (ctx.codeSpaces) return ctx.codeSpaces;
  const connector = liveConnector(platformOfConversation(ctx.channelId)) as Json | null;
  return (connector?.codeChannels as GoogleChatCodeSpaces | undefined) || null;
}

/**
 * Why `code_channel` `open` cannot be requested here ("" when it can, or when this is not a
 * "space" surface — Slack's native code channels answer for themselves).
 */
export function codeSpaceOpenProblem(ctx: Pick<Context, "channelId" | "codeSpaces">): string {
  if (!isSpaceKind(ctx.channelId)) return "";
  const surface = surfaceOf(ctx);
  if (!surface) return `${platformOr(platformOfConversation(ctx.channelId)).label} is not connected, so no code space can be opened right now.`;
  return surface.problem();
}

export function register(server: Parameters<typeof actionTool>[0], ctx: Context): void {
  const { channelId, slug, createdBy, threadKey, text, loadMeta } = ctx;
  if (!isSpaceKind(channelId)) return;
  const adapter = platformOr(platformOfConversation(channelId));
  const label = adapter.label;
  const refuse = (message: string) => ({ ...text(message), isError: true });

  const openSpace = async ({ task, name = "", mode = "auto" }: { task: string; name?: string; mode?: string }) => {
    const meta = await loadMeta();
    if (!meta) return text("No channel configuration found for this conversation.");
    if (meta.isDM) return text(`🚫 Code spaces can only be opened from a ${label} space, not from a DM.`);
    if (isCodeChannelMeta(meta)) return text("🚫 This is already a code space. Finish the task here, or ask in the origin space for another one.");
    const entry = await getChannelEntry(channelId);
    if (!entry) return text("No channel configuration found for this conversation.");
    if (entry.isDM || entry.type !== "channel") return text(`🚫 Code spaces can only be opened from a named ${label} space, not from a group chat.`);
    // The origin is a real thread of this space; a scheduled or background run has none.
    if (!adapter.validDeliveryThread?.(threadKey, channelId)) {
      return text("🚫 A code space starts from a thread in this space; this run has no originating thread (scheduled or background work cannot open one).");
    }
    const surface = surfaceOf(ctx);
    const blocked = codeSpaceOpenProblem(ctx);
    if (!surface || blocked) return text(`🚫 ${blocked || `${label} is not connected.`}`);
    try {
      const result = await surface.open({
        originChannelId: channelId, originSlug: slug, originMeta: meta,
        originDir: effectiveWorkDir(slug, { ...meta, cleanMode: false }), originThread: threadKey,
        requesterId: createdBy, name, task: sanitizeTask(task), mode: normalizeCodeChannelMode(mode),
      });
      const files = result.mode === "worktree" && result.branch
        ? `branch \`${result.branch}\` in a worktree inside the channel folder`
        : result.mode === "worktree"
          ? `the channel folder (the task worktree could not be created: ${result.worktreeError || "unknown reason"}; the agent will open it itself)`
          : "the channel's own files";
      const space = result.url ? `[${result.name.replace(/[[\]]/g, "")}](${result.url})` : result.name;
      const started = result.started ? " I have started working there." : ` The first turn could not be started automatically (${result.startError || "unknown reason"}); mention the app in the space to begin.`;
      return text(`✅ Opened code space ${space} for: ${result.meta?.codeChannel?.task || task}\nFiles: ${files}.${result.note ? ` Note: ${result.note}.` : ""}\n` +
        `The requester was added${result.manager ? " as a space manager" : ""}; add teammates from the space's member list.${started}`);
    } catch (error) {
      return text(`Couldn't open the code space: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const update = async ({ title, pr_url, refresh_diff }: { title?: string; pr_url?: string; refresh_diff?: boolean }) => {
    const meta = await loadMeta();
    if (!isCodeChannelMeta(meta)) return text(`🚫 This tool only works inside a ${label} code space.`);
    if (meta?.codeChannel.archivedAt) return text("🚫 This code space is archived.");
    if (!title && !pr_url && !refresh_diff) return text("Nothing to update — pass title, pr_url or refresh_diff.");
    const surface = surfaceOf(ctx);
    if (!surface) return refuse(`${label} is not connected.`);
    const lines = await surface.update(slug, meta as Json, { title, pr_url, refresh_diff });
    return text(lines.join("\n"));
  };

  const archive = async ({ summary = "" }: { summary?: string }) => {
    const meta = await loadMeta();
    if (!isCodeChannelMeta(meta)) return text(`🚫 This tool only works inside a ${label} code space.`);
    if (meta?.codeChannel.archivedAt) return text("This code space is already archived.");
    const surface = surfaceOf(ctx);
    if (!surface) return text(`Couldn't archive the code space: ${label} is not connected.`);
    try {
      const result = await surface.archive({ slug, meta: meta as Json, summary });
      return text(`✅ Archived the code space.${result.summaryShared ? " The wrap-up was posted in the origin thread." : ""}`);
    } catch (error) {
      return text(`Couldn't archive the code space: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  actionTool(server, ctx, {
    name: "code_channel",
    header: `${label} CODE SPACES: a new ${label} space the app creates for ONE task, where this agent works on it as one session, `
      + "the requester is added, and teammates can be added.",
    actions: {
      open: {
        audience: "everyone",
        fields: {
          task: z.string().min(3).max(2000).describe("The task the code space is for, in one or two sentences (becomes its purpose and the first turn's brief)."),
          name: z.string().max(100).optional().describe("Space name. Omit to name it after the task."),
          mode: z.enum(["auto", "worktree", "in_place"]).optional(),
        },
        line: `open a ${label} CODE SPACE for the task in this thread. Call it ONLY when the requester explicitly ` +
          "asks for a code channel or code space (\"open a code channel for this\"): a human must click Approve on the card before " +
          "anything is created. The new space inherits this space's folder, access, secrets and skills; the work happens on a new " +
          "branch in a git worktree inside the folder when it is a repository. Not available from a DM, a group chat or inside " +
          `another code space, and only when the gateway admin enabled ${label} code spaces. \`mode\`: ${MODE_HELP}`,
        handler: (args) => openSpace(args as { task: string; name?: string; mode?: string }),
      },
      update: {
        audience: "everyone",
        fields: {
          title: z.string().max(100).optional(),
          pr_url: z.string().max(2048).optional().describe("The https pull-request URL, once you opened one."),
          refresh_diff: z.boolean().optional().describe("Post the task branch's changed files (+/− lines) compared with its base."),
        },
        line: `inside a ${label} code space: rename the space (\`title\`), post the pull request (\`pr_url\`), or post a summary of the ` +
          `task branch's changes (\`refresh_diff:true\`). ${label} has no artifact tabs or context bar; share files with share_file. ` +
          "Each field is independent; omit what should not change. Only works in a code space",
        handler: (args) => update(args as { title?: string; pr_url?: string; refresh_diff?: boolean }),
      },
      archive: {
        audience: "everyone",
        fields: { summary: z.string().max(3500).optional().describe("The wrap-up (what was done, where the branch/PR is).") },
        line: `archive this ${label} code space when its task is done and the requester agreed. Posts \`summary\` as the wrap-up here and ` +
          "in the origin thread, marks the space archived and stops the gateway working in it; the space, its history and the task " +
          "branch stay. A human clicks Approve on the card first. Only works in a code space",
        handler: (args) => archive(args as { summary?: string }),
      },
    },
    replaces: ["open_code_channel", "update_code_channel", "archive_code_channel"],
  });
}
