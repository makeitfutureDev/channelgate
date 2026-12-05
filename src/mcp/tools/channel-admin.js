import { requireEnterpriseFeature } from "../../ee/feature-entitlements.js";
// Channel-admin tools for the gateway control MCP server: the channel's MCP allowlist, the
// mode switches (admin/bash/network/auto), working folder, Google Drive sync link, standing
// instructions + memory, the gateway updater, and the gateway-usage guide. Split out of
// gateway-server.js — registered via register(server, ctx); the tool contracts are unchanged.
import { z } from "zod";
import { getChannelVpnStatus, setChannelVpnEnabled } from "../../gateway/channel-vpn-control.js";
import { statSync } from "node:fs";
import path from "node:path";
import { getChannelMeta } from "../../config/store.js";
import { effectiveWorkDir, updateChannelInstructions } from "../../gateway/folders.js";
import { authorModeMeta, channelMode } from "../../gateway/modes.js";
import { effectiveMeta } from "../../gateway/effective-meta.js";
import { changeSettings } from "../../gateway/settings/service.ts";
import { POSTURE_AUTO, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP, followsTemplate } from "../../gateway/settings/posture.ts";
import { settingsToolDoor } from "./settings.ts";
import { memoryEnabled, applyMemoryOperations, MEMORY_SECTIONS } from "../../gateway/channel-memory.js";
import { searchChannelMemory, readChannelMemorySource } from "../../gateway/memory-search.js";
import { logEvent } from "../../util/logger.js";
// Every switch below rewrites the channel's security posture, so every successful one leaves an
// audit row naming the chat author who flipped it (config/channel-audit.js).
import { changeChannelSettings } from "../../config/channel-settings-service.ts";
import { assertNewConnectionSelections, connectionListById, connectionListRows, listAfterToggle, reselectedEntry, sameStoredSelection, selectedNames, selectionKeyFor } from "../../gateway/connection-selection.ts";
import { connectionStatusLine } from "../../gateway/connection-availability.ts";
import { connectionName } from "../../config/connection-list.ts";
import { engineLabel } from "../../engines/registry.js";
import { describeChannelApprovedHarnesses, setChannelApprovedHarnesses } from "../../gateway/approved-harnesses.js";
import { networkEnforcedFor } from "../../engines/network-policy.js";
import { getDriveSyncEnabled, getDriveSyncKeyJson, getDriveSyncKeyFile, getDriveSyncKeyEmail, getOrgAccessGrants } from "../../config/settings.js";
import { parseDriveFolderId, testChannelSync } from "../../gateway/drivesync.js";

// Human wording for a daemon drive-sync status ({ running, runningSince, last }).
function describeDriveSyncStatus(status) {
  if (!status) return "";
  const when = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  if (status.running) return `⏳ A sync pass is running now (started ${when(status.runningSince)}).`;
  const last = status.last;
  if (!last) return "No sync pass has run since the gateway last started.";
  const first = last.firstRun ? " (first full resync)" : "";
  return last.ok
    ? `✔️ Last sync succeeded at ${when(last.at)}${first}.`
    : `⚠️ Last sync failed at ${when(last.at)}${first}: ${last.summary || "unknown error"}`;
}
import { allowedFsRoots, allowedRootFor, listSubfolderNames, resolveWithinRoots } from "../../web/security.js";
import { forbiddenWorkDirReason } from "../../gateway/workdir-boundary.js";
import { EXTRA_FOLDER_MODES, MAX_EXTRA_FOLDERS, normalizeExtraFolders, validateExtraFolder } from "../../gateway/extra-folders.js";
import { formatUpdateResult, startUpdate } from "../../gateway/updater.js";
import { updateGatewayGuide, resetGatewayGuide, readGatewayGuide } from "../../gateway/guide.js";
import { slackThreadFor } from "../../platforms/thread-keys.ts";
import { listCustomMcps } from "../../gateway/custom-mcps.js";
import { audience } from "../tool-audience.ts";

export function register(server, ctx) {
  const { channelId, slug, createdBy, threadKey, activeEngine, text, daemon, requireAdmin, requireManage, loadMeta } = ctx;

  // Patch this channel's meta AND write the policy-audit row for whatever actually changed. The
  // replaced record is captured inside the store's write transaction, so the diff is against what
  // this call really overwrote even when another writer lands between the read and the commit.
  // Returns exactly what patchChannelMeta returns (null = channel not set up yet → nothing written,
  // and nothing audited). Every set_channel_* tool goes through here; a bare patchChannelMeta in
  // this file would be a posture change with no trail.
  // The write itself is the shared audited one (config/channel-settings-service.ts).
  async function patchAuditedMeta(patch) {
    return changeChannelSettings({ channelId, slug, actor: createdBy, source: "mcp", patch });
  }

  // The conversation's selected catalog connections are ONE list whichever harness runs
  // (gateway/connection-selection.ts); a license signing in as the channel's own account keeps its
  // own. The four tools keep their parameters (`names`) and act on the list the running license
  // reads; each entry says which harness cannot open it.
  const listFor = () => connectionListById(activeEngine);
  const rowsFor = async (meta, choice) => connectionListRows(meta || {}, choice, { organization: getOrgAccessGrants(), channelId });
  const sameName = (row, name) => row.name.toLowerCase() === String(name).toLowerCase() || row.key.toLowerCase() === String(name).toLowerCase();
  // The posture tools write through the settings layer (src/gateway/settings/posture.ts): the one
  // mode function every door uses, the run's real authority, and the layer's tool-door rules — a
  // run nobody started changes nothing, and entering or leaving Admin mode needs an organization
  // admin's approval card. A saved card is applied by the daemon as a run with origin "approval"
  // (server.js): that run carries the human click, so the layer is told the card was approved.
  // Each tool's own role check stays first, so no tool is easier than it was.
  // `change(meta)` → the changes to ask for, given the conversation as a turn reads it.
  async function changePosture(change) {
    const meta = await loadMeta();
    if (!meta) return { missing: true };
    if (!ctx.origin) return { ok: false, refusal: { text: "Settings can be changed only from a turn the gateway started: this run carries no origin." } };
    const changes = change(followsTemplate(meta) ? effectiveMeta(meta) : meta);
    if (!changes.length) return { ok: true, changed: [], notes: [] };
    const door = { ...settingsToolDoor(ctx), ...(ctx.origin === "approval" ? { cardApproved: true } : {}) };
    return changeSettings({ target: { channelId, slug }, scope: "channel", changes }, door);
  }
  const NOT_SET_UP = "Channel isn't set up yet — send a normal message first.";
  // The answer to a posture change: `said` once it is stored (or was already so), the layer's own words otherwise.
  const postureAnswer = (result, said) => (result.missing ? text(NOT_SET_UP) : result.ok ? text(said) : text(`🚫 ${result.refusal.text} Nothing was changed.`));

  server.registerTool(
    "list_available_mcps",
    audience("everyone", { description: "List the MCP servers available to allow in this channel (from the host's configured servers), with any harness that cannot open one.", inputSchema: {} }),
    async () => {
      const meta = await loadMeta();
      const rows = (await rowsFor(meta, listFor())).filter((row) => row.selectable || row.direct);
      if (!rows.length) return text("No MCP servers available on the host.");
      return text(rows.map((row) => `• ${row.name}${row.direct ? " (allowed here)" : ""}${row.connected ? "" : " (offline)"}${row.note ? ` — ${row.note}` : ""}`).join("\n"));
    }
  );

  server.registerTool(
    "list_channel_mcps",
    audience("everyone", { description: "List the MCP servers currently allowed in this channel.", inputSchema: {} }),
    async () => {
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
    }
  );

  server.registerTool(
    "add_channel_mcps",
    audience("manager", {
      description: "ADMINS / CHANNEL MANAGERS. Allow one or more MCP servers in this channel (by their names from list_available_mcps), for every harness that can open them. Takes effect on the next message.",
      inputSchema: { names: z.array(z.string()) },
    }),
    async ({ names }) => {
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
    }
  );

  server.registerTool(
    "remove_channel_mcps",
    audience("manager", {
      description: "ADMINS / CHANNEL MANAGERS. Stop allowing one or more MCP servers in this channel, for every harness. Takes effect on the next message.",
      inputSchema: { names: z.array(z.string()) },
    }),
    async ({ names }) => {
      if (!(await requireManage())) return text("Only this channel's managers (or an admin) can change its MCP servers.");
      const drop = new Set(names.map((n) => String(n).toLowerCase()));
      const choice = listFor();
      let removed = 0;
      // Atomic: filter the CURRENT list inside the store's write transaction (see add_channel_mcps).
      const next = await patchAuditedMeta((meta) => {
        if (!meta) return null;
        const selected = meta[choice.field] || [];
        const kept = selected.filter((entry) => !drop.has(connectionName(entry).toLowerCase()) && !drop.has(selectionKeyFor(choice, entry).toLowerCase()));
        removed = selected.length - kept.length;
        return { [choice.field]: kept };
      });
      if (!next) return text("Channel isn't set up yet.");
      return text(`🗑️ Removed ${removed} server(s). Now allowed: ${selectedNames(next[choice.field]).join(", ") || "(none)"}.\nActive on the next message.`);
    }
  );

  // ── Channel admin mode / full permissions (admins only) ─────────────────────────
  server.registerTool(
    "set_channel_admin_mode",
    audience("admin", {
      description:
        "ADMIN ONLY. Turn this channel's Admin/Full-access tool preset on or off. Admin authors bypass " +
        "engine tool permission prompts inside the channel's container; admitted non-admin authors retain " +
        "restricted tools. The container remains the filesystem/process boundary. While the operator's " +
        "separate gateway-wide Full-access home switch is on, qualifying channels also mount the operator's " +
        "whole home read-write, except masked container-engine storage; use current resolved mount facts. " +
        "This tool changes neither that global switch nor the network policy. Effective next message.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's admin mode.");
      // Leaving Admin mode keeps Worker when the conversation had shell access or Auto, as before.
      // Turning it off where it is not on changes nothing.
      const result = await changePosture((meta) => (enabled ? [{ key: POSTURE_MODE, value: "admin" }]
        : channelMode(meta) === "admin" ? [{ key: POSTURE_MODE, value: channelMode({ ...meta, adminMode: false }) }] : []));
      return postureAnswer(result,
        enabled
          ? "✅ Admin mode ON — admin authors bypass engine tool permission prompts inside this channel's container; non-admins retain restricted tools. Resolved mounts still apply, including the optional operator-home grant. Effective next message."
          : "✅ Admin mode OFF — this channel is back to the restricted tool allowlist (effective on the next message)."
      );
    }
  );

  server.registerTool(
    "set_channel_bash",
    audience("admin", {
      description:
        "ADMIN ONLY. Turn shell access on or off for this channel. With it ON, the agent can use Bash " +
        "and file-edit tools inside this channel's container. The tool preset does not add host mounts; " +
        "filesystem visibility follows the current resolved runtime, including any separately configured " +
        "Admin/Full-access operator-home grant. Network policy is a separate channel setting. " +
        "Takes effect on the next message.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's shell access.");
      // Shell access is the mode: on is Worker (Admin already has it), off is Read-only (which clears Auto).
      const result = await changePosture((meta) => (enabled && channelMode(meta) === "admin" ? [] : [{ key: POSTURE_MODE, value: enabled ? "worker" : "read" }]));
      return postureAnswer(result,
        enabled
          ? "✅ Bash + file edits ON inside this channel's container; resolved mounts and separate network policy still apply. Effective next message."
          : "✅ Bash preset OFF — read-only tool policy applies when no other mode enables writes. Effective next message."
      );
    }
  );

  server.registerTool(
    "set_channel_network",
    audience("admin", {
      description:
        "ADMIN ONLY. Set this channel's allowed network policy. This tool can change only the current channel. " +
        "For another channel, tell the user to open /settings or send the request in that channel, or ask an admin. " +
        "For ordinary proxy-mode containers, " +
        "on permits internet use (any public host, " +
        "no domain allowlist); off limits the channel to the engine endpoints and its selected connectors. " +
        "The gateway's egress proxy enforces this policy; the container has no network of its own. " +
        "Legacy open-bridge egress or rawNetwork (the open bridge beside the proxy) makes the policy advisory. In /sudo direct-host threads " +
        "it is advisory, with no OS-level egress cutoff. " +
        "Raw protocols tunnelled through the proxy remain subject to this policy. " +
        "Private and loopback addresses are refused unless an organization admin approved that exact host and port for this channel. " +
        "Cloud-metadata addresses are always refused. It grants no " +
        "host credential files or mounts. Takes effect on the next request.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's network access. Ask an admin to change Allow network in this channel's /settings.");
      const result = await changePosture(() => [{ key: POSTURE_NETWORK, value: Boolean(enabled) }]);
      if (!result.ok) return postureAnswer(result, "");
      const enforced = networkEnforcedFor({ meta: (await loadMeta()) || {} });
      return text(
        enabled
          ? `✅ Network ON — public internet allowed, with no domain allowlist${enforced ? " (through the egress proxy: private and loopback destinations require organization-admin approval for the exact host and port; cloud-metadata addresses stay blocked)" : ""}. Effective on the next request.`
          : enforced
            ? "✅ Network OFF — enforced by the egress proxy: only the engine endpoints and this channel's selected connectors are reachable. Effective on the next request."
            : "✅ Network OFF — policy instructs the engine not to use the network; for this channel it is advisory, not an egress cutoff (legacy bridge egress or rawNetwork). Effective next message."
      );
    }
  );

  server.registerTool(
    "get_channel_approved_harnesses",
    audience("everyone", {
      description:
        "Show which harnesses and licenses this channel may run on — its Approved harnesses list. " +
        "Everyone in the channel can then pick among them with /model. For an admin the answer also " +
        "lists every entry that can be approved, with the id to pass to set_channel_approved_harnesses.",
      inputSchema: {},
    }),
    async () => {
      return text(describeChannelApprovedHarnesses(await loadMeta(), { isAdmin: await requireAdmin() }));
    }
  );

  server.registerTool(
    "set_channel_approved_harnesses",
    audience("admin", {
      description:
        "ADMIN ONLY (Enterprise). Set which harnesses and licenses this channel may run on — the same " +
        "Approved harnesses list as channel Settings. `approved` is \"all\" (no restriction) or a list of " +
        "entries: `harness:claude` / `harness:codex` (every license of that harness, including ones added " +
        "later) and single license ids or names (see get_channel_approved_harnesses). The plain ids `claude` " +
        "and `codex` mean that harness's default sign-in only. The list must keep the license the channel " +
        "currently runs on. People in the channel choose among the approved entries with /model; a license " +
        "outside the list is refused for every turn, pool move and fallback. Applies to the next engine launch.",
      inputSchema: { approved: z.union([z.literal("all"), z.array(z.string().min(1).max(200)).min(1).max(100)]) },
    }),
    async ({ approved }) => {
      if (!ctx.origin) return text("Settings can be changed only from a turn the gateway started: this run carries no origin.");
      const door = { ...settingsToolDoor(ctx), ...(ctx.origin === "approval" ? { cardApproved: true } : {}) };
      const result = await setChannelApprovedHarnesses({ slug, channelId, isAdmin: await requireAdmin(), approved, door });
      return text(result.text);
    }
  );

  server.registerTool(
    "set_channel_auto_mode",
    audience("admin", {
      description:
        "ADMIN ONLY. Turn AUTO MODE on or off for this channel. With it ON, the agent works " +
        "autonomously: engine tool permission prompts are auto-approved and workspace writes are enabled. " +
        "The channel's container remains the boundary; resolved mounts and network policy are separate. " +
        "Explicit control-plane sign-offs still require their authorized human decision. Effective next message.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's auto mode.");
      const result = await changePosture(() => [{ key: POSTURE_AUTO, value: Boolean(enabled) }]);
      return postureAnswer(result,
        enabled
          ? "✅ Auto mode ON — engine tool prompts auto-approved and workspace writable inside the channel's container. Control-plane sign-offs still require a human decision. Effective next message."
          : "✅ Auto mode OFF — back to asking for approval on tool permissions (effective on the next message)."
      );
    }
  );

  server.registerTool(
    "set_channel_skill_swap",
    audience("manager", {
      description:
        "ADMINS / CHANNEL MANAGERS. Allow or forbid skill engine and model swapping in this conversation. With it ON, " +
        "a skill that declares a preferred model (its SKILL.md `model:` field) switches the turn to that model when the " +
        "skill is used: the same session is resumed on it when the model belongs to the current engine, and a skill " +
        "preferring the other engine is delegated to a background agent there. A person's /model pin always wins. " +
        "OFF (the default) leaves every skill on the conversation's configured model. Effective on the next use_skill call.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!(await requireManage())) return text("Only this channel's managers (or an admin) can change skill model swapping.");
      const result = await changePosture(() => [{ key: POSTURE_SKILL_SWAP, value: Boolean(enabled) }]);
      return postureAnswer(result,
        enabled
          ? "✅ Skill engine/model swapping ON — a skill with a preferred model switches the turn to it when used (a person's pin still wins)."
          : "✅ Skill engine/model swapping OFF — skills run on the conversation's configured model."
      );
    }
  );

  // A run can act only on its capability-bound channel. The daemon controls the host
  // helper; no container gains a shell, Podman socket, NET_ADMIN or credential mount.
  const vpnControl = ctx.vpnControl || { getStatus: getChannelVpnStatus, setEnabled: setChannelVpnEnabled };
  const vpnAccess = async () => (await ctx.verifyCapability?.())?.ok === true && await ctx.requireChannelAccess?.();
  server.registerTool("get_channel_vpn_status", audience("everyone", {
    description: "Read this channel's configured VPN status and missing secret names. Distinguishes connecting, connected, off and failed. Never returns secrets or profiles.",
    inputSchema: {},
  }), async () => {
    if (!await vpnAccess()) return text("You no longer have access to this channel's VPN status.");
    try { return text(JSON.stringify(await vpnControl.getStatus(channelId))); }
    catch { return text("VPN status is unavailable. Ask an administrator to check the service."); }
  });
  server.registerTool("set_channel_vpn", audience("manager", {
    description: "ADMINS / CHANNEL MANAGERS. Enable or disable this channel's already configured isolated VPN service, including automatic startup. Use when the user asks to turn VPN on/off. Does not configure profiles, change routes or grant container rights. A starting result is NOT a connected VPN; check get_channel_vpn_status for readiness and safe errors.",
    inputSchema: { enabled: z.boolean() },
  }), async ({ enabled }) => {
    const authorize = async () => await vpnAccess() && await requireManage();
    if (!await authorize()) return text("Only this channel's current managers or an administrator can control its VPN.");
    try { return text(JSON.stringify(await vpnControl.setEnabled(channelId, enabled, { actor: createdBy, source: "mcp", authorize }))); }
    catch (error) { return text(error.statusCode ? error.message : "VPN control failed. Refresh its status before retrying."); }
  });

  // ── Channel working folder (admins only) ────────────────────────────────────────
  server.registerTool(
    "get_channel_workdir",
    audience("everyone", { description: "Show the working folder this channel's agent runs in (or the default if none is set).", inputSchema: {} }),
    async () => {
      const meta = await loadMeta();
      const wd = (meta?.workDir || "").trim();
      return text(wd ? `This channel runs in: ${wd}` : "This channel uses the default gateway working folder (~/ChannelGate/<platform>/<channel>).");
    }
  );

  server.registerTool(
    "set_channel_workdir",
    audience("admin", {
      description:
        "ADMIN ONLY. Set the working folder this channel's agent runs in — an ABSOLUTE path to an " +
        "existing directory (e.g. a real project at /Users/me/Code/my-project). The agent reads/writes " +
        "there instead of the default gateway folder. Takes effect on the next message. Use " +
        "clear_channel_workdir to revert to the default.",
      inputSchema: { path: z.string() },
    }),
    async ({ path: dir }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's working folder.");
      const p = (dir || "").trim();
      if (!p || !path.isAbsolute(p)) return text("Provide an ABSOLUTE path, e.g. /Users/me/Code/my-project.");
      // Same containment as the admin UI's workDir field (src/web/security.js): the sandbox and
      // admin-mode runs execute in this folder, so it must realpath-resolve (symlinks followed)
      // inside the allowlisted root — an out-of-root or nonexistent path is refused.
      const roots = allowedFsRoots();
      const real = resolveWithinRoots(p, roots);
      if (!real) return text(`That path doesn't exist or is outside the allowed root${roots.length > 1 ? "s" : ""} (${roots.join(", ")}).`);
      // Existence was proven by resolveWithinRoot; the catch only guards a delete race.
      let isDir = false;
      try {
        isDir = statSync(real).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) return text(`That path is not a directory:\n${real}`);
      // Never the daemon's own trees or a parent exposing multiple conversations.
      // Exact workspace sharing is an explicit admin choice and inherits its existing setup.
      const forbidden = forbiddenWorkDirReason(real, { slug, allowSharedFolder: true });
      if (forbidden) return text(`Refused: ${real} is ${forbidden}. Choose a project directory instead.`);
      if (!(await patchAuditedMeta((meta) => (meta ? { workDir: real } : null)))) {
        return text("Channel isn't set up yet — send a normal message first.");
      }
      const linked = (await getChannelMeta(slug))?.workspaceLink;
      return text(`✅ This channel now runs in:\n${real}\n${linked ? `Shared setup is linked to ${linked.name}; edit shared settings there. Harness and model remain independent.\n` : ""}Active on the next message. (Dangerous tools still also require admin mode + an admin author.)`);
    }
  );

  server.registerTool(
    "clear_channel_workdir",
    audience("admin", { description: "ADMIN ONLY. Revert this channel to the default gateway working folder.", inputSchema: {} }),
    async () => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's working folder.");
      if (!(await patchAuditedMeta((meta) => (meta ? { workDir: "" } : null)))) {
        return text("Channel isn't set up yet.");
      }
      return text("✅ Reverted to the default gateway working folder (on the next message).");
    }
  );

  // ── Additional folders (admins only) ─────────────────────────────────────────────
  // Host directories mounted beside the work folder at their identical paths, so one directory
  // can be shared by several channels that each keep their own work folder
  // (src/gateway/extra-folders.js). Validated like the work folder; a symlink in the work folder
  // pointing at a mounted entry then resolves inside the container.
  server.registerTool(
    "list_channel_folders",
    audience("everyone", { description: "Show the additional host folders mounted into this channel's container beside its working folder, with each one's read-write/read-only mode.", inputSchema: {} }),
    async () => {
      const meta = await loadMeta();
      const entries = normalizeExtraFolders(meta?.extraFolders);
      if (!entries.length) return text("This channel mounts no additional folders. Its container sees only its working folder, clean workspace and artifacts.");
      return text(`Additional folders mounted into this channel's container:\n${entries.map((entry) => `• ${entry.path} — ${entry.mode === "ro" ? "read-only" : "read-write"}`).join("\n")}`);
    }
  );

  server.registerTool(
    "add_channel_folder",
    audience("admin", {
      description:
        "ADMIN ONLY. Mount an additional host folder into this channel's container at its identical ABSOLUTE path, " +
        "beside the working folder (e.g. a project several channels share, or a mounted file server). `mode` is " +
        "\"rw\" (default) or \"ro\". The folder must be an existing directory inside the allowed root, outside the " +
        "daemon's own trees (runtime root, SSH and engine logins, container storage), and must not overlap the working " +
        "folder or another entry. Another conversation's folder is allowed: this channel's members then see its files, " +
        "instructions and memory. Takes effect on the next " +
        "message (the container is recreated). Once mounted, a symlink in the working folder pointing at it resolves.",
      inputSchema: { path: z.string(), mode: z.enum(EXTRA_FOLDER_MODES).optional() },
    }),
    async ({ path: dir, mode }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's additional folders.");
      const meta = await loadMeta();
      if (!meta) return text("Channel isn't set up yet — send a normal message first.");
      const current = normalizeExtraFolders(meta.extraFolders);
      if (current.length >= MAX_EXTRA_FOLDERS) return text(`This channel already mounts ${MAX_EXTRA_FOLDERS} additional folders, the maximum. Remove one first.`);
      const checked = validateExtraFolder(dir, { slug, workDir: effectiveWorkDir(slug, { ...meta, cleanMode: false }), others: current });
      if (checked.error) return text(checked.error);
      const entry = { path: checked.path, mode: mode === "ro" ? "ro" : "rw" };
      if (!(await patchAuditedMeta((m) => (m ? { extraFolders: [...normalizeExtraFolders(m.extraFolders), entry] } : null)))) {
        return text("Channel isn't set up yet — send a normal message first.");
      }
      return text(`✅ ${entry.path} is now mounted into this channel's container (${entry.mode === "ro" ? "read-only" : "read-write"}) at the same path. Active on the next message, which recreates the container.`);
    }
  );

  server.registerTool(
    "remove_channel_folder",
    audience("admin", { description: "ADMIN ONLY. Stop mounting an additional host folder into this channel's container (pass the exact path shown by list_channel_folders).", inputSchema: { path: z.string() } }),
    async ({ path: dir }) => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's additional folders.");
      const wanted = path.resolve(String(dir || "").trim());
      let removed = false;
      const next = await patchAuditedMeta((m) => {
        if (!m) return null;
        const current = normalizeExtraFolders(m.extraFolders);
        const kept = current.filter((entry) => entry.path !== wanted);
        removed = kept.length !== current.length;
        return removed ? { extraFolders: kept } : null;
      });
      if (!next) return text(removed ? "Channel isn't set up yet." : `${wanted} is not one of this channel's additional folders. Use list_channel_folders to see them.`);
      return text(`✅ ${wanted} is no longer mounted into this channel's container (on the next message).`);
    }
  );

  server.registerTool(
    "list_folders",
    audience("admin", {
      description:
        "ADMIN ONLY. Browse folders on the host machine to find one to use with set_channel_workdir or add_channel_folder. " +
        "Pass an absolute `path` to list its sub-folders (defaults to the primary allowed root). Returns the " +
        "resolved path, its parent (to go up), each sub-folder's full path (to go down or to set), and — at the " +
        "primary root — the other allowed roots an admin configured (Settings → Container runtime).",
      inputSchema: { path: z.string().optional() },
    }),
    async ({ path: dir }) => {
      if (!(await requireAdmin())) return text("Only admins can browse the host filesystem.");
      // Browsing is confined to the same allowlisted root as set_channel_workdir / the admin UI.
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

  // ── Channel Google Drive sync link (get: anyone; set/clear: admins only) ────────
  // A per-channel Drive folder link (meta.syncDriveFolder) two-way-syncs into the folder's Drive/
  // subdir on a timer (src/gateway/drivesync.js). Until now it was settable only from the admin UI;
  // these tools let an admin wire it up by asking. The global enable switch and the service-account
  // key are separate admin-only Settings — the folder link alone does nothing until those are set.

  // Advisory one-liner: is the scheduled sync actually armed right now? (folder link aside.)
  function driveSyncStatusLine({ linked = true } = {}) {
    const enabled = getDriveSyncEnabled();
    const hasKey = Boolean((getDriveSyncKeyJson() || "").trim() || (getDriveSyncKeyFile() || "").trim());
    if (enabled && hasKey) {
      return linked
        ? "Drive sync is enabled and a service-account key is configured — this folder will sync on the next sweep."
        : "Drive sync is enabled and a service-account key is configured. Link a folder to this channel to enable its sync.";
    }
    const missing = [];
    if (!enabled) missing.push("the global switch is OFF");
    if (!hasKey) missing.push("no service-account key is configured");
    return `⚠️ Not syncing yet — ${missing.join(" and ")} (an admin sets these in Settings → Google Drive sync).`;
  }

  server.registerTool(
    "get_channel_drive_folder",
    audience("everyone", { description: "Show this channel's Google Drive sync folder link (the Drive folder two-way-synced with the channel's whole working folder, minus agent instructions, memory and secrets), or that none is set.", inputSchema: {} }),
    async () => {
      const meta = await loadMeta();
      const link = (meta?.syncDriveFolder || "").trim();
      if (!link) return text(`No Google Drive folder is linked to this channel (sync off).\n${driveSyncStatusLine({ linked: false })}`);
      const id = parseDriveFolderId(link);
      let last = "";
      try {
        if (daemon.available("drivesync")) last = describeDriveSyncStatus((await daemon.call("drivesync", { action: "status", slug }))?.status);
      } catch {}
      return text(`This channel syncs with: ${link}${id ? ` (folder id ${id})` : ""}\nSynced with the whole channel folder (agent instructions, memory, secrets and anything in .driveignore stay local).\n${driveSyncStatusLine()}${last ? `\n${last}` : ""}`);
    }
  );

  server.registerTool(
    "sync_channel_drive",
    audience("everyone", {
      description:
        "Sync THIS channel's linked Google Drive folder NOW (two-way rclone bisync into the channel " +
        "folder, minus agent instructions, memory and secrets) instead of waiting for the next scheduled sweep. Use when someone " +
        "asks to 'sync Drive', 'pull the latest from Drive' or 'push my files to Drive'. Only syncs the " +
        "folder already linked to this channel (see get_channel_drive_folder); it cannot target another " +
        "channel. Waits up to ~40s for the result; a longer pass keeps running in the gateway — check it " +
        "later with get_channel_drive_folder. Needs Drive sync enabled and a service-account key in Settings.",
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
      if (!result.done) return text("⏳ Drive sync started and is still running in the gateway (large folders or the first full resync can take minutes). Check the outcome later with get_channel_drive_folder.");
      return text(describeDriveSyncStatus(result.status) || "Drive sync finished.");
    }
  );

  server.registerTool(
    "set_channel_drive_folder",
    audience("admin", {
      description:
        "ADMIN ONLY. Link a Google Drive folder to THIS channel so it two-way-syncs (rclone bisync) on a " +
        "timer with the channel's WHOLE working folder. Agent instructions and skills (CLAUDE.md, AGENTS.md, " +
        ".claude/, …), MEMORY.md/memory/, secrets (.env, keys), .git and dependency trees never cross, " +
        "and a .driveignore file at the folder root adds exclusions. Pass `link` as a Drive folder URL " +
        "(https://drive.google.com/drive/folders/<id>), an ?id=<id> open link, or a bare folder id. " +
        "Runs a read-only connection test and reports the result. NOTE: also needs Drive sync enabled " +
        "globally + a service-account key configured in Settings, and the folder shared with the service " +
        "account. Takes effect on the next sync. Use clear_channel_drive_folder to turn it off.",
      inputSchema: { link: z.string() },
    }),
    async ({ link }) => {
      if (!(await requireAdmin())) return text("Only admins can set this channel's Google Drive sync folder.");
      requireEnterpriseFeature("driveSync");
      const raw = (link || "").trim();
      const folderId = parseDriveFolderId(raw);
      if (!folderId) return text("That doesn't look like a Google Drive folder link. Paste the folder URL (…/folders/<id>), an ?id=<id> link, or the bare folder id.");
      if (!(await patchAuditedMeta((meta) => (meta ? { syncDriveFolder: raw } : null)))) {
        return text("Channel isn't set up yet — send a normal message first.");
      }
      const lines = [`✅ Linked this channel to Google Drive folder id ${folderId}. It syncs with the whole channel folder on the next sweep (agent instructions, memory and secrets stay local; add exclusions in .driveignore).`];
      const email = (getDriveSyncKeyEmail() || "").trim();
      if (email) lines.push(`Make sure the folder is shared (Editor) with the service account: ${email}`);
      // Same read-only `rclone lsf` check the admin UI's Test button uses — proves the service account
      // authenticates AND can see the folder. Never throws; returns a clean message when no key/rclone.
      try {
        const t = await testChannelSync({ syncDriveFolder: raw });
        lines.push(t.ok ? "✔️ Connection test passed — the service account can see the folder." : `⚠️ Connection test failed:\n${t.output}`);
      } catch (e) {
        lines.push(`⚠️ Couldn't run the connection test: ${e.message}`);
      }
      lines.push(driveSyncStatusLine());
      return text(lines.join("\n"));
    }
  );

  server.registerTool(
    "clear_channel_drive_folder",
    audience("admin", { description: "ADMIN ONLY. Unlink this channel's Google Drive folder (turns the scheduled two-way sync off). Already-synced files are left in place on both sides.", inputSchema: {} }),
    async () => {
      if (!(await requireAdmin())) return text("Only admins can change this channel's Google Drive sync folder.");
      if (!(await patchAuditedMeta((meta) => (meta ? { syncDriveFolder: "" } : null)))) {
        return text("Channel isn't set up yet.");
      }
      return text("✅ Unlinked — this channel's Google Drive sync is off (on the next sweep). The existing Drive/ folder is left as-is.");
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
        "Never use this tool as a fallback for missing skill/schedule access. `text` is appended " +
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
        "Auto/Admin channels start immediately; Read/Worker channels require a Slack approval click.",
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
          `🚀 Update transaction ${started.transaction.id} started. Preflight, snapshot, dependency audit/tests, restart, Slack + isolated Claude health checks, and automatic rollback are enabled. The final result will be posted in this thread. Details: ~/.channelgate/logs/update.log.`,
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
        "the restart is cancelled and reported in this thread. Admin mode starts without another click; " +
        "Auto/Read/Worker modes require a Slack approval.",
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
          reason: "Slack admin restart",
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
  // The `gateway-usage` skill is the Slack operating manual injected into every channel folder. Its
  // built-in default ships in the repo (git — restorable); admins can override any file live and it
  // propagates to every channel on the next message. See src/gateway/guide.js.
  server.registerTool(
    "get_gateway_guide",
    audience("everyone", {
      description:
        "Show the gateway-usage guide (the Slack operating manual injected into every channel). With " +
        "no args, lists its files and flags whether the active version is the built-in default or a " +
        "customized override. Pass `file` (e.g. \"SKILL.md\" or \"references/reminders.md\") to read " +
        "that file's current content.",
      inputSchema: { file: z.string().optional() },
    }),
    async ({ file }) => {
      try {
        const r = await readGatewayGuide({ file: file || "" });
        if (r.content !== undefined) {
          return text(`📄 ${r.file}${r.overridden ? " (customized override)" : " (built-in default)"}:\n\n${r.content}`);
        }
        const lines = r.files.map((f) => `• ${f.file}${f.overridden ? "  — customized" : ""}`);
        const head = r.overridden ? "This guide has admin customizations (override active)." : "This guide is the built-in default (no customizations).";
        return text(`${head}\n${lines.join("\n")}\n\nRead one with get_gateway_guide file:"references/<name>.md".`);
      } catch (e) {
        return text(`Couldn't read the gateway guide: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "update_gateway_guide",
    audience("admin", {
      description:
        "ADMIN ONLY. Customize the gateway-usage guide (the Slack operating manual every channel " +
        "reads). Replaces one file's content in the override overlay on top of the built-in default; " +
        "it propagates to every channel on the next message. `file` is the path within the skill — " +
        "\"SKILL.md\" (the always-on overview; default) or \"references/<name>.md\" (a reference page; " +
        "creating a new reference name is allowed). `content` is the full new Markdown for that file. " +
        "Keep it GENERAL (how to operate the gateway in Slack) — org-specific facts belong in channel " +
        "memory/instructions. Use reset_gateway_guide to restore the built-in default.",
      inputSchema: { file: z.string().optional(), content: z.string() },
    }),
    async ({ file, content }) => {
      if (!(await requireAdmin())) return text("Only admins can edit the gateway-usage guide.");
      try {
        const r = await updateGatewayGuide({ file: file || "SKILL.md", content });
        return text(
          `✅ Updated the gateway-usage guide file \`${r.file}\`. It applies in every channel on the next message. ` +
            `Restore the built-in default with reset_gateway_guide (file:"${r.file}" for just this file, or no file for the whole guide).`
        );
      } catch (e) {
        return text(`Couldn't update the guide: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "reset_gateway_guide",
    audience("admin", {
      description:
        "ADMIN ONLY. Restore the gateway-usage guide to its built-in default (the version shipped in " +
        "the repo). Pass `file` (e.g. \"SKILL.md\" or \"references/reminders.md\") to reset just that " +
        "file; omit `file` to drop ALL customizations and restore the entire guide. Takes effect in " +
        "every channel on the next message.",
      inputSchema: { file: z.string().optional() },
    }),
    async ({ file }) => {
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
  );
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
      description: "Search THIS channel's uncapped persistent memory. Use request-relevant terms; returns ranked source paths and excerpts without loading the whole memory library.",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(20).optional() },
    }),
    async ({ query, limit }) => {
      if (!slug) return text("No channel context — can't search memory here.");
      const meta = await memoryToolMeta(ctx);
      if (!memoryEnabled(meta)) return text("Channel memory is disabled here.");
      try {
        const hits = await searchChannelMemory(effectiveWorkDir(slug, meta), slug, query, limit);
        if (!hits.length) return text(`No channel memory matched “${String(query).slice(0, 120)}”.`);
        return text(hits.map((hit) => `• ${hit.source} — ${hit.excerpt}`).join("\n"));
      } catch (error) {
        return text(`Couldn't search channel memory: ${error.message}`);
      }
    }
  );
  server.registerTool(
    "read_channel_memory",
    audience("everyone", {
      description: "Read one source returned by search_channel_memory. Accepts MEMORY.md or memory/<topic>.md; never use it to load every source preemptively.",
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
