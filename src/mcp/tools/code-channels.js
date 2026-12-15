// Native code channels (Slack's) as one gateway tool, `code_channel`, whose `action` opens,
// updates or archives one (src/mcp/tool-actions.ts). `open` is a durable control-plane card: the model may
// only ASK (the person's own words are the request), a human clicks Approve, and the daemon then
// creates the channel, the task worktree and the first turn. `update` keeps a code channel's
// artifact tabs, context bar and title current from inside it; `archive` ends it behind a card
// anyone working in the channel can approve. The older names are retired (../tool-names.ts). The
// chat system's calls are its adapter's `codeChannels` service (src/platforms/contract.js
// ADAPTER_SERVICES), so this module imports no chat system.
import { z } from "zod";
import { slackThreadFor } from "../../platforms/thread-keys.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { capabilitiesFor, platformService } from "../../platforms/registry.js";
import { effectiveWorkDir } from "../../gateway/folders.js";
import { getChannelEntry } from "../../config/store.js";
import { isCodeChannelMeta, normalizeCodeChannelMode, sanitizeTask } from "../../gateway/code-channels.js";
import { actionTool } from "../tool-actions.ts";

// A code channel named in words: its stored "#name", else its id.
const channelLabel = ({ name = "", channelId = "" } = {}) => (/^#\S/.test(String(name || "")) ? String(name) : String(channelId || "the code channel"));

const MODE_HELP = "\"auto\" (default: a task branch in a git worktree when the folder is a repository, else the channel's own files), \"worktree\" or \"in_place\".";

export function register(server, ctx) {
  const { channelId, slug, createdBy, threadKey, text, loadMeta, daemon } = ctx;
  // Slack's native code channels only; a surface that opens an ordinary new conversation for the
  // task ("space") registers the same tool and actions from tools/code-spaces.ts.
  const platform = platformOfConversation(channelId);
  if (capabilitiesFor(platform).codeChannels !== "native") return;
  const native = platformService(platform, "codeChannels")();
  const open = ctx.openCodeChannel || native.open;
  // Tests inject a fake Slack API; production uses the bot-token client.
  const api = ctx.codeChannelApi ? { api: ctx.codeChannelApi } : {};

  const openChannel = async ({ task, name = "", mode = "auto", private: isPrivate }) => {
    const meta = await loadMeta();
    if (!meta) return text("No channel configuration found for this conversation.");
    if (meta.isDM) return text("🚫 Code channels can only be opened from a channel, not from a DM.");
    if (isCodeChannelMeta(meta)) return text("🚫 This is already a code channel. Finish the task here, or ask in the origin channel for another one.");
    const originThreadTs = slackThreadFor(threadKey) || "";
    if (!originThreadTs) return text("🚫 A code channel starts from a message in this channel; this run has no originating message (scheduled or background work cannot open one).");
    const entry = await getChannelEntry(channelId);
    if (!entry) return text("No channel configuration found for this conversation.");
    try {
      const result = await open({
        originChannelId: channelId,
        originSlug: slug,
        originEntry: entry,
        originMeta: meta,
        originDir: effectiveWorkDir(slug, { ...meta, cleanMode: false }),
        originThreadTs,
        originMessageTs: originThreadTs,
        requesterId: createdBy,
        name,
        task: sanitizeTask(task),
        mode: normalizeCodeChannelMode(mode),
        isPrivate,
      }, api);
      let kickoff = "";
      try {
        if (daemon?.available?.("code-channel")) {
          await daemon.call("code-channel", { action: "kickoff", channelId: result.channelId, requesterId: createdBy, task: result.meta?.codeChannel?.task || task });
          kickoff = " I have started working there.";
        }
      } catch (error) {
        kickoff = ` The first turn could not be started automatically (${error.message}); say hello in the channel to begin.`;
      }
      const files = result.mode === "worktree" && result.branch
        ? `branch \`${result.branch}\` in a worktree inside the channel folder`
        : result.mode === "worktree"
          ? `the channel folder (the task worktree could not be created: ${result.worktreeError || "unknown reason"}; the agent will open it itself)`
          : "the channel's own files";
      // The approval card shows this text as written (no chat markup is drawn there), so it names
      // the channel; the card links it from `_meta.opened` (gateway/approvals.ts). The id is said
      // in words for the agent that reads this result, so its own reply can still point there.
      return {
        ...text(`✅ Opened code channel ${channelLabel(result)} for: ${result.meta?.codeChannel?.task || task}\nFiles: ${files}.${result.note ? ` Note: ${result.note}.` : ""}${kickoff}\nChannel id: ${result.channelId}.`),
        _meta: { opened: { conversationId: result.channelId, label: "Open the code channel" } },
      };
    } catch (error) {
      const prefix = (await native.isEligibilityError(error.code)) ? "Couldn't open a code channel — " : "Couldn't open the code channel: ";
      return text(`${prefix}${error.message}`);
    }
  };

  const update = async ({ title, context_items, view, refresh_diff }) => {
    const meta = await loadMeta();
    if (!isCodeChannelMeta(meta)) return text("🚫 This tool only works inside a Slack code channel.");
    if (meta.codeChannel.archivedAt) return text("🚫 This code channel is archived.");
    const lines = [];
    if (title) {
      try {
        const { appliedTitle } = await native.rename(meta.channelId, title, api);
        lines.push(`✔️ Title: ${appliedTitle || title.trim()}${appliedTitle && appliedTitle !== title.trim().slice(0, 200) ? " (Slack refuses `:` and most other punctuation in session titles)" : ""}`);
      }
      catch (error) { lines.push(`❌ Title: ${error.message}`); }
    }
    if (Array.isArray(context_items) && context_items.length) {
      try {
        const defaults = await native.defaultContextItems(meta.codeChannel, effectiveWorkDir(meta.codeChannel.originSlug, { ...meta, cleanMode: false }));
        const merged = await native.normalizeContextItems([...context_items, ...defaults]);
        await native.setContext(meta.channelId, merged, api);
        lines.push(`✔️ Context bar: ${merged.map((i) => i.label).join(" · ")}`);
      } catch (error) { lines.push(`❌ Context bar: ${error.message}`); }
    }
    if (view) {
      try {
        const data = await native.setView(meta.channelId, view, api);
        lines.push(`✔️ ${view.type} tab ${view.name || view.key || view.pr_url || ""} published (version ${data.content_version ?? "?"}).`);
        if (view.type === "pull_request") {
          const defaults = await native.defaultContextItems(meta.codeChannel, effectiveWorkDir(meta.codeChannel.originSlug, { ...meta, cleanMode: false }));
          await native.setContext(meta.channelId, await native.normalizeContextItems([...defaults, { key: "pr", label: "Pull request", icon: "link", url: view.pr_url }]), api).catch(() => {});
        }
      } catch (error) { lines.push(`❌ ${view.type} tab: ${error.message}`); }
    }
    if (refresh_diff) {
      const result = await native.refresh(meta, { force: true, ...api });
      lines.push(result.ok ? (result.skipped ? "✔️ Code tab: no changes to publish." : `✔️ Code tab refreshed (${result.files} file${result.files === 1 ? "" : "s"}).`) : `❌ Code tab: ${result.error || "not available"}`);
    }
    return text(lines.length ? lines.join("\n") : "Nothing to update — pass title, context_items, view or refresh_diff.");
  };

  const archive = async ({ summary = "" }) => {
    const meta = await loadMeta();
    if (!isCodeChannelMeta(meta)) return text("🚫 This tool only works inside a Slack code channel.");
    if (meta.codeChannel.archivedAt) return text("This code channel is already archived.");
    try {
      const result = await native.archive({ slug, meta, summary }, api);
      return text(`✅ Archived ${channelLabel({ name: meta.name, channelId: result.channelId })}.${result.summaryTs ? " The wrap-up was shared back into the origin thread." : ""}`);
    } catch (error) {
      return text(`Couldn't archive the code channel: ${error.message}`);
    }
  };

  actionTool(server, ctx, {
    name: "code_channel",
    header: "Slack CODE CHANNELS: a dedicated channel where this agent works on one task, with a Code tab (the task branch's diff), "
      + "artifact tabs and a context bar, and where teammates can join.",
    actions: {
      open: {
        audience: "everyone",
        fields: {
          task: z.string().min(3).max(2000).describe("The task the code channel is for, in one or two sentences (becomes the session's purpose)."),
          name: z.string().max(80).optional().describe("Channel name. Omit to let Slack name it after the request."),
          mode: z.enum(["auto", "worktree", "in_place"]).optional(),
          private: z.boolean().optional().describe("Force a private channel. Default: same as this channel."),
        },
        line: "open a Slack CODE CHANNEL for the task in this thread. Call it ONLY "
          + "when the requester explicitly asks for a code channel (\"open a code channel\", \"work on this in a code channel\"): a human "
          + "must click Approve on the card before anything is created. The new channel inherits this channel's folder, access, "
          + "secrets and skills; the work happens on a new branch in a git worktree inside the folder when it is a repository. "
          + "Not available from a DM or from inside another code channel. `mode`: " + MODE_HELP,
        handler: openChannel,
      },
      update: {
        audience: "everyone",
        fields: {
          title: z.string().max(200).optional(),
          context_items: z.array(z.object({ key: z.string().max(64), label: z.string().max(128), icon: z.string().optional(), url: z.string().optional() })).max(5).optional(),
          view: z.object({
            type: z.enum(["html", "block_kit", "canvas", "pull_request"]),
            key: z.string().max(255).optional().describe("Stable tab key (a file name such as preview.html); later calls with the same key replace the tab."),
            name: z.string().max(80).optional().describe("Tab label."),
            content: z.string().optional().describe("html: a complete self-contained HTML document (rendered sandboxed)."),
            blocks: z.array(z.any()).max(50).optional().describe("block_kit: the blocks."),
            canvas_id: z.string().optional(),
            pr_url: z.string().optional().describe("pull_request: the https pull-request URL."),
          }).optional(),
          refresh_diff: z.boolean().optional(),
        },
        line: "inside a Slack code channel: publish or refresh an artifact tab (`view`: an html preview, a block_kit view, a canvas by "
          + "id, or a pull_request by URL; the Code diff tab refreshes automatically after every turn, `refresh_diff:true` forces it), "
          + "add context-bar items (`context_items`, up to 5 incl. the defaults; icons: " + native.contextBarIcons.join(", ") + "), or "
          + "retitle the session (`title`). Each field is independent; omit what should not change. Only works in a code channel",
        handler: update,
      },
      archive: {
        audience: "everyone",
        fields: { summary: z.string().max(3900).optional().describe("The wrap-up to post before archiving (what was done, where the branch/PR is).") },
        line: "archive this Slack code channel when its task is done and the requester agreed. Posts `summary` as the wrap-up message "
          + "(shared back into the origin thread), closes the session and archives the channel; history and artifact tabs stay readable "
          + "and searchable, the task branch stays on disk. A human clicks Approve on the card first. Only works in a code channel",
        handler: archive,
      },
    },
  });
}
