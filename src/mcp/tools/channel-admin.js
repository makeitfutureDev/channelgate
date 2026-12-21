// Channel-admin tools for the gateway control MCP server: the channel's MCP allowlist
// (`channel_connections`), the host folder browser, a Google Drive sync now, standing
// instructions + memory, the gateway updater, and the gateway-usage guide (`gateway_guide`). The
// conversation's mode, Auto, network, skill model swap, approved harnesses, work folder, additional
// folders, Drive folder and VPN are settings: `change_setting` / `list_settings` (./settings.ts).
// Split out of gateway-server.js — registered via register(server, ctx); the tool contracts are
// unchanged.
import { z } from "zod";
import path from "node:path";
import { getChannelMeta } from "../../config/store.js";
import { effectiveWorkDir, updateChannelInstructions } from "../../gateway/folders.js";
import { authorModeMeta } from "../../gateway/modes.js";
import { memoryEnabled, applyMemoryOperations, MEMORY_SECTIONS } from "../../gateway/channel-memory.js";
import { searchChannelRecall, recallText, readChannelMemorySource } from "../../gateway/memory-search.ts";
import { logEvent } from "../../util/logger.js";
// Every connection change below rewrites the channel's policy, so every successful one leaves an
// audit row naming the chat author who made it (config/channel-audit.js).
import { changeChannelSettings } from "../../config/channel-settings-service.ts";
import { assertNewConnectionSelections, connectionListById, connectionListRows, listAfterToggle, reselectedEntry, sameStoredSelection, selectedNames, selectionKeyFor } from "../../gateway/connection-selection.ts";
import { connectionStatusLine } from "../../gateway/connection-availability.ts";
import { connectionName } from "../../config/connection-list.ts";
import { engineLabel } from "../../engines/registry.js";
import { getOrgAccessGrants } from "../../config/settings.js";
import { describeDriveSyncStatus } from "../../gateway/drive-status.ts";

import { allowedFsRoots, allowedRootFor, listSubfolderNames, resolveWithinRoots } from "../../web/security.js";
import { formatUpdateResult, startUpdate } from "../../gateway/updater.js";
import { updateGatewayGuide, resetGatewayGuide, readGatewayGuide, compareGatewayGuide, keepGatewayGuide } from "../../gateway/guide.js";
import { FLAGGED_STATES, isBroken, needsLook, overrideFlag, day } from "../../gateway/guide-overrides.ts";
import { lostPlaceholderWarning } from "../../gateway/guide-placeholders.ts";
import { retiredMentionsWarning } from "../tool-names.ts";
import { slackThreadFor } from "../../platforms/thread-keys.ts";
import { listCustomMcps } from "../../gateway/custom-mcps.js";
import { audience } from "../tool-audience.ts";
import { actionTool } from "../tool-actions.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from "../../platforms/registry.js";

export function register(server, ctx) {
  const { channelId, slug, createdBy, threadKey, activeEngine, text, daemon, requireAdmin, requireManage, loadMeta } = ctx;
  // The chat system this conversation runs on, named in the words a tool shows.
  const chatLabel = platformOr(platformOfConversation(channelId)).label;

  // Patch this channel's meta AND write the policy-audit row for whatever actually changed. The
  // replaced record is captured inside the store's write transaction, so the diff is against what
  // this call really overwrote even when another writer lands between the read and the commit.
  // Returns exactly what patchChannelMeta returns (null = channel not set up yet → nothing written,
  // and nothing audited). Every MCP connection change here goes through it; a bare patchChannelMeta
  // in this file would be a policy change with no trail.
  // The write itself is the shared audited one (config/channel-settings-service.ts).
  async function patchAuditedMeta(patch) {
    return changeChannelSettings({ channelId, slug, actor: createdBy, source: "mcp", patch });
  }

  // The conversation's selected catalog connections are ONE list whichever harness runs
  // (gateway/connection-selection.ts); a license signing in as the channel's own account keeps its
  // own. `channel_connections` (merged in 0.7.3 from list_available_mcps, list_channel_mcps,
  // add_channel_mcps and remove_channel_mcps, retired names in ../tool-names.ts) acts on the list
  // the running license reads, with `names` as before; each entry says which harness cannot open it.
  const listFor = () => connectionListById(activeEngine);
  const rowsFor = async (meta, choice) => connectionListRows(meta || {}, choice, { organization: getOrgAccessGrants(), channelId });
  const sameName = (row, name) => row.name.toLowerCase() === String(name).toLowerCase() || row.key.toLowerCase() === String(name).toLowerCase();
  const NAMES = z.array(z.string());
  actionTool(server, ctx, {
    name: "channel_connections",
    header: "The MCP servers (connections) allowed in this channel, out of those the host offers.",
    actions: {
      available: {
        audience: "everyone",
        fields: {},
        line: "List the MCP servers available to allow in this channel (from the host's configured servers), with any harness that cannot open one.",
        handler: async () => {
          const meta = await loadMeta();
          const rows = (await rowsFor(meta, listFor())).filter((row) => row.selectable || row.direct);
          if (!rows.length) return text("No MCP servers available on the host.");
          return text(rows.map((row) => `• ${row.name}${row.direct ? " (allowed here)" : ""}${row.connected ? "" : " (offline)"}${row.note ? ` — ${row.note}` : ""}`).join("\n"));
        },
      },
      list: {
        audience: "everyone",
        fields: {},
        line: "List the MCP servers currently allowed in this channel.",
        handler: async () => {
          const meta = await loadMeta();
          const choice = listFor();
          const names = selectedNames(meta?.[choice.field]);
          // Custom MCP connections (gateway/custom-mcps.js) are added by a person in the admin UI and
          // reach every engine; names only — a URL may carry a query-string key.
          const custom = listCustomMcps(meta?.customMcps, "channel").map((m) => m.serverName);
          const customLine = custom.length ? `\nCustom MCP servers here (every engine; managed in the admin UI): ${custom.join(", ")}` : "";
          const unavailable = names.length ? await connectionStatusLine(activeEngine, meta?.[choice.field] || [], { channelId }) : "";
          const where = choice.engine ? `for ${engineLabel(activeEngine)}` : "(one list for every harness)";
          return text((names.length ? `Allowed here ${where}: ${names.join(", ")}${unavailable ? `\n${unavailable}` : ""}` : `No extra MCP servers are allowed in this channel ${where} (personal/shared Composio + gateway controls are built in when configured).`) + customLine);
        },
      },
      add: {
        audience: "manager",
        fields: { names: NAMES },
        line: "ADMINS / CHANNEL MANAGERS. Allow one or more MCP servers in this channel (by their names from action `available`), for every harness that can open them. Takes effect on the next message.",
        handler: async ({ names }) => {
          if (!(await requireManage())) return text("Only this channel's managers (or an admin) can change its MCP servers.");
          const choice = listFor();
          const rows = await rowsFor(await loadMeta(), choice);
          const requested = [];
          const unknown = [];
          for (const name of names) {
            const row = rows.find((item) => sameName(item, name));
            if (!row?.selection) unknown.push(name);
            else if (!requested.some((item) => item.key === row.key)) requested.push(row);
          }
          try { await assertNewConnectionSelections(choice, requested.map((row) => row.selection), [], { channelId: choice.engine ? channelId : "" }); }
          catch (error) { return text(error.message); }
          const added = [];
          const refreshed = [];
          // Atomic merge: the current list is re-read inside the store's write transaction, so a
          // concurrent add/remove (daemon or another run) can't be clobbered by a stale whole-record save.
          const next = await patchAuditedMeta((meta) => {
            if (!meta) return null; // channel isn't set up yet — nothing written
            added.length = 0; // fresh pass over the current list
            refreshed.length = 0;
            let current = [...(meta[choice.field] || [])];
            for (const row of requested) {
              const index = current.findIndex((entry) => selectionKeyFor(choice, entry) === row.key);
              if (index < 0) {
                current = listAfterToggle(current, choice, row.key, { activate: true, selection: row.selection });
                added.push(row.name);
                continue;
              }
              // Selected again: an entry picked from one harness's catalog gains the descriptor of every
              // harness that opens it now (checked above like a new selection), in place. This is what
              // an availability note asking to select it again means.
              // A channel account's own list keeps its entries as they are, as before.
              if (choice.engine) continue;
              const entry = reselectedEntry(current[index], row.selection);
              if (sameStoredSelection(current[index], entry)) continue;
              current = current.map((item, at) => (at === index ? entry : item));
              refreshed.push(row.name);
            }
            return { [choice.field]: current };
          });
          if (!next) return text("Channel isn't set up yet — send a normal message first.");
          const changed = [...added, ...refreshed];
          const notes = requested.filter((row) => changed.includes(row.name) && row.note).map((row) => `${row.name}: ${row.note}`);
          return text(`✅ Allowed: ${added.join(", ") || "(nothing new)"}${refreshed.length ? `\nSelected again for every harness that can open ${refreshed.length === 1 ? "it" : "them"}: ${refreshed.join(", ")}` : ""}${unknown.length ? `\nUnknown or unavailable (ignored): ${unknown.join(", ")}` : ""}${notes.length ? `\n${notes.join("\n")}` : ""}\nActive on the next message in this channel.`);
        },
      },
      remove: {
        audience: "manager",
        fields: { names: NAMES },
        line: "ADMINS / CHANNEL MANAGERS. Stop allowing one or more MCP servers in this channel, for every harness. Takes effect on the next message.",
        handler: async ({ names }) => {
          if (!(await requireManage())) return text("Only this channel's managers (or an admin) can change its MCP servers.");
          const drop = new Set(names.map((n) => String(n).toLowerCase()));
          const choice = listFor();
          let removed = 0;
          // Atomic: filter the CURRENT list inside the store's write transaction (see action `add`).
          const next = await patchAuditedMeta((meta) => {
            if (!meta) return null;
            const selected = meta[choice.field] || [];
            const kept = selected.filter((entry) => !drop.has(connectionName(entry).toLowerCase()) && !drop.has(selectionKeyFor(choice, entry).toLowerCase()));
            removed = selected.length - kept.length;
            return { [choice.field]: kept };
          });
          if (!next) return text("Channel isn't set up yet.");
          return text(`🗑️ Removed ${removed} server(s). Now allowed: ${selectedNames(next[choice.field]).join(", ") || "(none)"}.\nActive on the next message.`);
        },
      },
    },
  });

  // The conversation's VPN, work folder and additional folders are settings since 0.7.3: read
  // with `list_settings`, changed with `change_setting` (./settings.ts). Browsing the host for a
  // folder stays a tool of its own.
  server.registerTool(
    "list_folders",
    audience("admin", {
      description:
        "ADMIN ONLY. Browse folders on the host machine to find one to use with change_setting `workspace.workDir` or `workspace.extraFolders`. " +
        "Pass an absolute `path` to list its sub-folders (defaults to the primary allowed root). Returns the " +
        "resolved path, its parent (to go up), each sub-folder's full path (to go down or to set), and — at the " +
        "primary root — the other allowed roots an admin configured (Settings → Container runtime).",
      inputSchema: { path: z.string().optional() },
    }),
    async ({ path: dir }) => {
      if (!(await requireAdmin())) return text("Only admins can browse the host filesystem.");
      // Browsing is confined to the same allowlisted root as the work folder setting / the admin UI.
      const roots = allowedFsRoots();
      const target = resolveWithinRoots(dir && dir.trim() ? dir.trim() : roots[0], roots);
      if (!target) return text(`That path doesn't exist or is outside the allowed root${roots.length > 1 ? "s" : ""} (${roots.join(", ")}).`);
      const root = allowedRootFor(target, roots);
      try {
        const folders = await listSubfolderNames(target);
        const parent = path.dirname(target);
        const parentOk = parent !== target && Boolean(allowedRootFor(parent, roots));
        const head = `📂 ${target}\n${parentOk ? `↑ up: ${parent}` : "(top of an allowed root)"}`;
        const body = folders.length ? folders.map((f) => `📁 ${path.join(target, f)}`).join("\n") : "(no sub-folders)";
        const others = target === roots[0] && roots.length > 1 ? `\n\nOther allowed roots:\n${roots.slice(1).map((r) => `📁 ${r}`).join("\n")}` : "";
        return text(`${head}\n\n${body}${others}`);
      } catch (e) {
        return text(`Couldn't list ${target}: ${e.message}`);
      }
    }
  );

  // ── Sync the channel's Google Drive folder now (anyone) ──────────────────────────────────────
  // The Drive folder link itself (meta.syncDriveFolder) is the setting `workspace.driveFolder`
  // (./settings.ts): read with `list_settings`, linked and unlinked with `change_setting`. It
  // two-way-syncs into the channel folder on a timer (src/gateway/drivesync.js); this starts a pass now.
  server.registerTool(
    "sync_channel_drive",
    audience("everyone", {
      description:
        "Sync THIS channel's linked Google Drive folder NOW (two-way rclone bisync into the channel " +
        "folder, minus agent instructions, memory and secrets) instead of waiting for the next scheduled sweep. Use when someone " +
        "asks to 'sync Drive', 'pull the latest from Drive' or 'push my files to Drive'. Only syncs the " +
        "folder already linked to this channel (the setting `workspace.driveFolder`, shown by list_settings); it cannot target another " +
        "channel. Waits up to ~40s for the result; a longer pass keeps running in the gateway — check the outcome " +
        "later with list_settings. Needs Drive sync enabled and a service-account key in Settings.",
      inputSchema: {},
    }),
    async () => {
      if (!daemon.available("drivesync")) return text("Drive sync can't be started from this run (the gateway daemon isn't reachable).");
      let result;
      try {
        result = await daemon.call("drivesync", { action: "sync", slug, waitMs: 40_000 }, { timeoutMs: 60_000 });
      } catch (e) {
        return text(`Couldn't start the Drive sync: ${e.message}`);
      }
      if (!result?.ok) return text(`⚠️ Drive sync not started: ${result?.error || "unknown error"}`);
      if (result.busy) return text(`A sync pass for this channel is already running — no second one was started.\n${describeDriveSyncStatus(result.status)}`);
      if (!result.done) return text("⏳ Drive sync started and is still running in the gateway (large folders or the first full resync can take minutes). Check the outcome later with list_settings.");
      return text(describeDriveSyncStatus(result.status) || "Drive sync finished.");
    }
  );

  // ── Channel standing instructions (any allowed user; replace = admins) ──────────
  server.registerTool(
    "update_channel_instructions",
    audience("everyone", {
      description:
        "Add a STANDING rule/instruction to THIS channel's CLAUDE.md — the channel's persistent " +
        "instructions that every future session (both engines, and after /clear) reads at start. " +
        "Use only for behavior across tasks in this conversation, after classifying the scope. " +
        "Always/from-now-on wording alone is not enough: reusable task procedures belong in their " +
        "relevant skill; changes to one automation belong in its existing schedule instructions. " +
        "Never use this tool as a fallback for missing skill, schedule or setting access: a work " +
        "folder, mode or any other setting is changed with change_setting, and when the requester " +
        "may not change it, say who can instead of writing a rule. `text` is appended " +
        "below the existing content as-is (write it as a ready " +
        "instruction, e.g. '- Always reply in German.'). Durable per-channel FACTS still belong in " +
        "MEMORY.md — this file is for RULES about how to behave. An append is saved for approval by " +
        "anyone working in this channel, with no deadline: the tool returns pending immediately and " +
        "the gateway applies it on approval, even after a restart; Deny/Comment cancels it. Use at " +
        "most 2400 characters without triple-backtick fences so the entire rule fits on the card. " +
        "mode:'replace' rewrites the whole channel section (admins only) and applies at once — quote " +
        "the complete new instructions in your reply so the thread shows what changed.",
      inputSchema: {
        text: z.string(),
        mode: z.enum(["append", "replace"]).optional(),
      },
    }),
    async ({ text: body, mode }) => {
      if (!slug) return text("No channel context — can't update instructions here.");
      const t = String(body || "").trim();
      if (!t) return text("Nothing to add — pass the rule text.");
      if (mode === "replace" && !(await requireAdmin())) {
        return text("Only admins can replace the whole channel instructions — use append (the default).");
      }
      try {
        const meta = (await getChannelMeta(slug)) || {};
        const { path: file } = await updateChannelInstructions(slug, meta, { text: t, replace: mode === "replace" });
        return text(
          `✅ ${mode === "replace" ? "Replaced" : "Added to"} this channel's standing instructions (${file}). ` +
            "Every new session in this channel starts with it from now on." +
            (mode === "replace" ? " Quote the complete new instructions in your reply so everyone in the thread sees what changed." : "")
        );
      } catch (e) {
        return text(`Couldn't update the channel instructions: ${e.message}`);
      }
    }
  );

  registerMemoryTool(server, ctx);
  registerMemoryReadTools(server, ctx);

  // ── Update the gateway (admins only) ─────────────────────────────────────────────
  server.registerTool(
    "update_gateway",
    audience("admin", {
      description:
        "ENTERPRISE ADMIN ONLY. Update the gateway to the latest version: git pull, install deps, migrate working " +
        "folders, and restart the service. The bot goes offline for a few seconds while it restarts. " +
        "Runs detached so it survives the restart; progress is logged to ~/.channelgate/logs/update.log. " +
        "An admin's call starts it in every mode, with no approval card; anyone else is refused.",
      inputSchema: {},
    }),
    async () => {
      if (!(await requireAdmin())) return text("Only admins can update the gateway.");
      try {
        const started = startUpdate({
          source: "mcp",
          context: {
            channelId,
            // The run's session key is not always a Slack thread_ts (scheduled/background runs); resolve
            // it or the update result post is rejected with invalid_thread_ts.
            threadTs: slackThreadFor(threadKey) || "",
            userId: createdBy,
          },
        });
        if (!started.ok) {
          if (started.conflict) {
            return text(`An update is already active (${started.transaction?.phase || "starting"}, transaction ${started.transaction?.id || "unknown"}).`);
          }
          return text(formatUpdateResult(started.transaction));
        }
        return text(
          `🚀 Update transaction ${started.transaction.id} started. Preflight, snapshot, dependency audit/tests, restart, chat connection + isolated engine health checks, and automatic rollback are enabled. The final result will be posted in this thread. Details: ~/.channelgate/logs/update.log.`,
        );
      } catch (e) {
        return text(`Couldn't start the update: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "restart_gateway",
    audience("admin", {
      description:
        "ADMIN ONLY. Safely restart the gateway daemon. The daemon lets this requesting turn finish, " +
        "checks foreground turns, background jobs, API runs, and update transactions, then rechecks " +
        "every 30 seconds for up to five minutes. It restarts only after work is idle; if work remains, " +
        "the restart is cancelled and reported in this thread. An admin's call queues it in every mode, " +
        "with no approval card; anyone else is refused.",
      inputSchema: {},
    }),
    async () => {
      if (!(await requireAdmin())) return text("Only admins can restart the gateway.");
      if (!daemon.available("restart")) return text("Safe restart is unavailable right now.");
      try {
        const result = await daemon.call("restart", {
          channelId,
          threadKey,
          requestedBy: createdBy,
          reason: `${chatLabel} admin restart`,
        }, { timeoutMs: 15_000 });
        if (!result.ok) return text(result.message || `Couldn't queue the safe restart: ${result.error || "unknown error"}`);
        return text(
          `🔄 Safe restart queued (${result.id}). END YOUR TURN now. The daemon will wait up to ${Math.round((result.waitMs || 0) / 60_000)} minutes for ongoing work, recheck automatically, and post here before restarting or if it cancels.`,
        );
      } catch (e) {
        return text(`Couldn't queue the safe restart: ${e.message}`);
      }
    },
  );

  // ── The gateway-usage guide (read: anyone; edit/restore: admins) ────────────────
  // The `gateway-usage` skill is the chat operating manual injected into every channel folder,
  // resolved for each conversation's chat system. Its built-in default ships in the repo (git —
  // restorable); admins can override any file live and it propagates to every channel on the next
  // message. See src/gateway/guide.js. `gateway_guide` (merged in 0.7.3 from get_gateway_guide,
  // update_gateway_guide and reset_gateway_guide, retired names in ../tool-names.ts): each action's
  // handler is its own function below, so a later action is one more entry.
  // An admin-saved page records the shipped page it was based on (src/gateway/guide-overrides.ts):
  // `get` flags a page the shipped manual has moved past, `compare` shows the difference and `keep`
  // marks the saved page as reviewed. A saved page that still names a retired tool is flagged as
  // broken (an agent following it is refused), and saving one says so; nothing is ever blocked or
  // rewritten. The flags are the same for everyone; who may act on them differs (`keep`, `update`
  // and `reset` are an admin's).
  const staleHint = async () => ((await requireAdmin())
    ? "See the difference with gateway_guide action `compare`, then `reset` the page to the shipped one or `keep` the saved page as reviewed."
    : "See the difference with gateway_guide action `compare`; an admin can keep the saved page or reset it to the shipped one.");
  const brokenHint = async () => ((await requireAdmin())
    ? "Replace each older name with the call references/renamed-tools.md names (gateway_guide action `update`), or `reset` the page to the shipped one."
    : "An admin can update the page with the new names or reset it to the shipped one.");
  const statusLine = (status) => `${status.platformLabel ? `${status.platformLabel} page; ` : ""}${overrideFlag(status)}`;
  const pageFlag = async (status) => {
    if (!status || !needsLook(status)) return "";
    const hints = [...(FLAGGED_STATES.has(status.state) ? [await staleHint()] : []), ...(isBroken(status) ? [await brokenHint()] : [])];
    return `⚠️ Admin-saved page: ${statusLine(status)}. ${hints.join(" ")}\n`;
  };

  async function guideGet({ file }) {
    try {
      const r = await readGatewayGuide({ file: file || "" });
      if (r.content !== undefined) {
        const flag = await pageFlag(r.status);
        const tokens = (r.placeholders || []).map((token) => `\`${token}\``).join(", ");
        const raw = tokens ? `Raw page: each conversation's folder copy has ${tokens} filled in for its chat system; keep ${r.placeholders.length === 1 ? "it" : "them"} in a new text of this page.\n` : "";
        return text(`📄 ${r.file}${r.overridden ? " (customized override)" : " (built-in default)"}:\n${flag}${raw}\n${r.content}`);
      }
      const byFile = new Map((r.status || []).map((entry) => [entry.file, entry]));
      const lines = r.files.map((f) => `• ${f.file}${f.overridden ? `  — customized${byFile.has(f.file) ? ` (${statusLine(byFile.get(f.file))})` : ""}` : ""}`);
      const head = r.overridden ? "This guide has admin customizations (override active)." : "This guide is the built-in default (no customizations).";
      const stale = (r.status || []).filter((entry) => entry.state === "stale").length;
      const broken = (r.status || []).filter(isBroken).length;
      const warning = (stale ? `\n⚠️ ${stale} admin-saved page${stale === 1 ? " is" : "s are"} older than the shipped page. ${await staleHint()}` : "")
        + (broken ? `\n⚠️ ${broken} admin-saved page${broken === 1 ? " is" : "s are"} BROKEN: ${broken === 1 ? "it names" : "they name"} gateway tools that are refused now. ${await brokenHint()}` : "");
      return text(`${head}${warning}\n${lines.join("\n")}\n\nRead one with gateway_guide action \`get\` file:"references/<name>.md".`);
    } catch (e) {
      return text(`Couldn't read the gateway guide: ${e.message}`);
    }
  }

  async function guideUpdate({ file, content }) {
    if (!(await requireAdmin())) return text("Only admins can edit the gateway-usage guide.");
    try {
      const r = await updateGatewayGuide({ file: file || "SKILL.md", content, by: createdBy });
      const still = r.status?.state === "stale"
        ? ` ⚠️ This saved page is still based on an older shipped version (${overrideFlag(r.status)}): see the difference with gateway_guide action \`compare\` (against "base" for what shipped changed since), or \`keep\` it once reviewed.`
        : r.wasStale && r.status?.state === "unknown"
          ? ` ⚠️ The page this save replaced was older than the shipped page, and it is not known which shipped version it was based on: see the difference with gateway_guide action \`compare\`, or \`keep\` it once reviewed.`
          : "";
      const broken = retiredMentionsWarning(r.status?.retiredNames || [], "This saved page");
      const lost = lostPlaceholderWarning(r.lostPlaceholders || [], r.file);
      return text(
        `✅ Updated the gateway-usage guide file \`${r.file}\`. It applies in every channel on the next message. ` +
          `Restore the built-in default with gateway_guide action \`reset\` (file:"${r.file}" for just this file, or no file for the whole guide).${still}${broken ? `\n${broken}` : ""}${lost ? `\n${lost}` : ""}`
      );
    } catch (e) {
      return text(`Couldn't update the guide: ${e.message}`);
    }
  }

  async function guideCompare({ file, against }) {
    try {
      const r = await compareGatewayGuide({ file, against: against || "shipped" });
      if (!r.ok) return text(r.reason);
      if (r.identical) {
        return text(r.against === "base"
          ? `The shipped page \`${r.file}\` has not changed since the version the admin-saved page is based on.`
          : `The admin-saved page \`${r.file}\` is the same as the shipped page.`);
      }
      const what = r.against === "base"
        ? `What the shipped page \`${r.file}\` changed since the version the admin-saved page is based on (lines with + are in today's shipped page):`
        : `How the admin-saved page \`${r.file}\` differs from the shipped page (lines with - are only in the saved page, + only in the shipped page):`;
      const clipped = r.inputClipped ? "\nOnly the first 5000 lines of each page were compared." : "";
      // The pages hold code fences of their own: the diff's fence is longer than any run inside it.
      const fence = "`".repeat(Math.max(3, ...(r.diff.match(/`+/g) || []).map((run) => run.length + 1)));
      return text(`${what}\n\n${fence}diff\n${r.diff}${fence}${clipped}`);
    } catch (e) {
      return text(`Couldn't compare the guide page: ${e.message}`);
    }
  }

  async function guideKeep({ file }) {
    if (!(await requireAdmin())) return text("Only admins can keep an admin-saved page of the gateway-usage guide.");
    try {
      const r = await keepGatewayGuide({ file, by: createdBy });
      const version = r.base.commit ? ` (shipped version ${r.base.commit.slice(0, 8)}${r.base.committedAt ? ` of ${day(r.base.committedAt)}` : ""})` : "";
      return text(
        `✅ Kept the admin-saved page \`${r.file}\` as reviewed against the current shipped page${version}. Every channel keeps receiving the saved page; ` +
          "it is flagged again only when the shipped page changes. Restore the shipped page any time with gateway_guide action `reset`."
      );
    } catch (e) {
      return text(`Couldn't keep the guide page: ${e.message}`);
    }
  }

  async function guideReset({ file }) {
    if (!(await requireAdmin())) return text("Only admins can restore the gateway-usage guide.");
    try {
      const r = await resetGatewayGuide({ file: file || "" });
      return text(
        r.file
          ? `✅ Restored the built-in default for \`${r.file}\`. Active in every channel on the next message.`
          : "✅ Restored the entire gateway-usage guide to its built-in default (all customizations dropped). Active in every channel on the next message."
      );
    } catch (e) {
      return text(`Couldn't restore the guide: ${e.message}`);
    }
  }

  actionTool(server, ctx, {
    name: "gateway_guide",
    header: "The gateway-usage guide: the chat operating manual injected into every channel, resolved for each conversation's chat system. Its built-in default ships with the gateway; an admin's override of a file applies in every channel on the next message. " +
      "The copy in a conversation's folder is GENERATED (overrides applied, placeholders such as {{PLATFORM}} replaced with that chat system's name) and shows neither which pages an admin saved nor whether one is out of date or broken: " +
      "answer whether the manual is customized, out of date or broken with `get`, never from the folder's files.",
    actions: {
      get: {
        audience: "everyone",
        fields: { file: z.string().optional() },
        line: "Show the guide. With no `file`, lists its files, says which are admin-saved and flags a saved page older than " +
          "the shipped one or naming a retired tool. Pass `file` (e.g. \"SKILL.md\" or \"references/reminders.md\") to read " +
          "that file's raw text, placeholders kept.",
        handler: guideGet,
      },
      compare: {
        audience: "everyone",
        fields: { file: z.string(), against: z.enum(["shipped", "base"]).optional() },
        line: "Show how an admin-saved page differs, as a unified line diff. `file` is the page (e.g. \"references/reminders.md\"). " +
          "`against` is \"shipped\" (default: the saved page against today's shipped page) or \"base\" (what the shipped page changed " +
          "since the version the saved page was based on; refused when that version is not known). Changes nothing.",
        handler: guideCompare,
      },
      update: {
        audience: "admin",
        fields: { file: z.string().optional(), content: z.string() },
        line: "ADMIN ONLY. Customize the guide: replaces one file's content in the override overlay; it applies in every " +
          "channel on the next message. `file` is the path within the skill — \"SKILL.md\" (the always-on overview; default) " +
          "or \"references/<name>.md\" (a reference page; a new name is allowed). `content` is the full new Markdown, built " +
          "from the text `get` file:… returns (keep its placeholders such as {{PLATFORM}}), never from the folder's copy. " +
          "Keep it GENERAL (how to operate the gateway in chat) — org-specific facts belong in channel " +
          "memory/instructions. An admin approves it on a card before the file is written. `reset` restores the built-in default.",
        handler: guideUpdate,
      },
      reset: {
        audience: "admin",
        fields: { file: z.string().optional() },
        line: "ADMIN ONLY. Restore the guide to its built-in default (the version shipped in " +
          "the repo). Pass `file` (e.g. \"SKILL.md\" or \"references/reminders.md\") to reset just that " +
          "file; omit `file` to drop ALL customizations and restore the entire guide. Takes effect in " +
          "every channel on the next message.",
        handler: guideReset,
      },
      keep: {
        audience: "admin",
        fields: { file: z.string() },
        line: "ADMIN ONLY. Keep an admin-saved page as reviewed against today's shipped page: the page stays as saved in every " +
          "channel and is no longer flagged as older, until the shipped page changes again. `file` is the page.",
        handler: guideKeep,
      },
    },
  });
}

// The run derives its Lean exception from the authenticated author's current rank. Use
// the same decision at each tool call: saved cleanMode alone can differ from the run's
// effective context. requireAdmin is built from verified capability claims, handles the
// fixed API admin principal, and refuses agent principals; arguments cannot confer rank.
async function memoryToolMeta(ctx) {
  const meta = (await getChannelMeta(ctx.slug)) || {};
  return authorModeMeta(meta, { isAdminAuthor: await ctx.requireAdmin() });
}

export function registerMemoryReadTools(server, ctx) {
  const { slug, text } = ctx;
  server.registerTool(
    "search_channel_memory",
    audience("everyone", {
      description:
        "Search what THIS channel already knows: its persistent memory (every saved fact and topic passage) and the text documents kept in its work folder (journals, notes, tables). " +
        "Pass one to three distinctive words, not a sentence. Passages holding every word rank first; partial matches follow, marked with the words they lack. " +
        "Search before answering from an estimate something this channel may have established (“as usual”, “like last time”, a recurring recipe, price, account or procedure).",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(20).optional() },
    }),
    async ({ query, limit }) => {
      if (!slug) return text("No channel context — can't search memory here.");
      const meta = await memoryToolMeta(ctx);
      if (!memoryEnabled(meta)) return text("Channel memory is disabled here.");
      try {
        return text(recallText(await searchChannelRecall(effectiveWorkDir(slug, meta), query, { limit }), query));
      } catch (error) {
        return text(`Couldn't search channel memory: ${error.message}`);
      }
    }
  );
  server.registerTool(
    "read_channel_memory",
    audience("everyone", {
      description: "Read one memory source returned by search_channel_memory. Accepts MEMORY.md or memory/<topic>.md; never use it to load every source preemptively. A document of the work folder that the search returned is opened with your own file tools, not with this one.",
      inputSchema: { source: z.string() },
    }),
    async ({ source }) => {
      if (!slug) return text("No channel context — can't read memory here.");
      const meta = await memoryToolMeta(ctx);
      if (!memoryEnabled(meta)) return text("Channel memory is disabled here.");
      try {
        const body = await readChannelMemorySource(effectiveWorkDir(slug, meta), source);
        return body == null ? text(`Memory source not found: ${source}`) : text(body);
      } catch (error) {
        return text(`Couldn't read channel memory: ${error.message}`);
      }
    }
  );
}

// ── Channel memory (any allowed user) ────────────────────────────────────────────
// Registered on its own so the background memory review (CG_TOOLSET=memory-review, see
// gateway/memory-review.js) can expose ONLY this tool. Never approval-gated (policy 2026-08-07).
//
// After a few failed saves in a row this process stops asking for a retry and tells the model to
// move on (Hermes' consolidation-failure cap): a fragile replace/add must never loop a turn to
// repeated validation failures and swallow the user's reply.
const MAX_MEMORY_FAILURES = 3;
let memoryFailures = 0;
const MEMORY_ACTIONS = ["add", "replace", "remove", "write_topic"];
const memoryOpShape = {
  action: z.enum(MEMORY_ACTIONS),
  text: z.string().optional(),
  old: z.string().optional(),
  section: z.string().optional(),
  topic: z.string().optional(),
  content: z.string().optional(),
};
export function registerMemoryTool(server, ctx) {
  const { channelId, slug, createdBy, origin, text } = ctx;
  server.registerTool(
    "update_channel_memory",
    audience("everyone", {
      description:
        "Save to THIS channel's PERSISTENT memory — durable facts future sessions must know. The " +
        "memory is stored as uncapped Markdown and is retrieved on demand; memory/<topic>.md files " +
        "carry depth, referenced from MEMORY.md as [[topic]].\n" +
        "HOW: make ALL changes in ONE call via `operations` (each {action, text?, old?, section?, " +
        "topic?, content?}). The complete batch is validated before writing; concurrent gateway saves are serialized. Individual files are replaced atomically, but a process crash may interrupt a multi-file batch and has no character ceiling. The bare " +
        "action/text/old fields are for a single change. Actions: 'add' (one concise declarative " +
        "line in `text`; optional `section`: " + MEMORY_SECTIONS.join(" | ") + "), 'replace' (a " +
        "unique `old` substring → the WHOLE line becomes `text`; prefer this over near-duplicate " +
        "adds), 'remove' (drop lines containing `old`), 'write_topic' (`topic` + `content` → " +
        "memory/<topic>.md for depth; keep an index pointer line \"… → [[topic]]\").\n" +
        "WHEN: the user corrects you or states a preference or decision; you learn a stable fact " +
        "about accounts, ids, paths, conventions, or the environment; you find a gotcha or technique " +
        "that will matter again. Priority: preferences & corrections > decisions > environment facts " +
        "> techniques. Do a final check before your last reply: did this thread teach something " +
        "durable?\n" +
        "SKIP: task progress, completed-work logs, PR/issue numbers, commit SHAs, temporary paths, " +
        "raw data — anything stale within a week. Write declarative facts ('Alex prefers X'), not " +
        "imperatives. Classify ongoing requests first: task procedures belong in skills, automation " +
        "changes in existing schedule instructions, and channel-wide behavior in update_channel_instructions. " +
        "Do not rephrase those instructions as preferences to save them here. Never store secrets.",
      inputSchema: {
        action: z.enum(MEMORY_ACTIONS).optional(),
        text: z.string().optional(),
        old: z.string().optional(),
        section: z.string().optional(),
        topic: z.string().optional(),
        content: z.string().optional(),
        operations: z.array(z.object(memoryOpShape)).optional(),
      },
    }),
    async (args = {}) => {
      if (!slug) return text("No channel context — can't save memory here.");
      const ops = Array.isArray(args.operations) && args.operations.length
        ? args.operations
        : args.action
          ? [{ action: args.action, text: args.text || "", old: args.old || "", section: args.section || "", topic: args.topic || "", content: args.content || "" }]
          : [];
      if (!ops.length) return text("Memory not saved: pass an action (add, replace, remove, write_topic) or an `operations` array.");
      try {
        const meta = await memoryToolMeta(ctx);
        if (!memoryEnabled(meta)) return text("Channel memory is disabled for this channel (enable it in the admin UI).");
        const r = await applyMemoryOperations(effectiveWorkDir(slug, meta), meta, ops);
        memoryFailures = 0;
        // The save itself is the metric: the Audit feed reads these rows to show how much memory
        // activity a channel really has (review-driven saves are labelled).
        await logEvent("memory_saved", { channel: channelId, author: createdBy, slug, actions: r.counts, review: origin === "memory_review", indexChars: r.usage.used });
        const what = r.indexChanged && r.topics.length ? "updated (index + topic)" : r.topics.length ? "topic saved" : r.indexChanged ? "updated" : "unchanged";
        const meter = r.meter ? ` — ${r.meter}` : "";
        return text(`✅ Memory ${what} (${r.path})${meter}. ${r.note || ""}`.trim());
      } catch (e) {
        memoryFailures += 1;
        if (memoryFailures >= MAX_MEMORY_FAILURES) {
          memoryFailures = 0;
          return text(`Memory not saved: ${e.message} That is ${MAX_MEMORY_FAILURES} failed saves in a row — skip saving for now and answer the user; consolidate the index next time.`);
        }
        return text(`Memory not saved: ${e.message}`);
      }
    }
  );
}
