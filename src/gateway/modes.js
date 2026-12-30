import { NETWORK_ADVISORY_NOTE, networkEnforcedFor } from "../engines/network-policy.js";
import { authorizeSudoRuntime } from "../runtimes/sudo-authority.js";
import { channelAccessOf, manageAccessOf } from "../config/channel-settings.ts";

// A channel's capability "mode" is a friendly name over the underlying flags (adminMode,
// allowBash, autoMode). One mode = one canonical flag combination. `allowNetwork` is orthogonal
// (shown alongside, set with its own toggle), so /mode doesn't touch it.
//
//   read  — read-only tools; anything else asks for approval (buttons)
//   bash  — Bash + file writes inside the channel's container
//   auto  — autonomous: prompts auto-approved
//   admin — full tools, permission prompts bypassed (admin authors only); the container is still
//           the boundary, and the work folder is what it sees of the host

// Base modes and independent modifiers. Legacy presets remain accepted at API boundaries.
export const BASE_MODE_FLAGS = {
  read: { adminMode: false, allowBash: false },
  worker: { adminMode: false, allowBash: true },
  admin: { adminMode: true, allowBash: true },
};
export const MODES = Object.keys(BASE_MODE_FLAGS);
export const MODE_FLAGS = BASE_MODE_FLAGS;
const LABELS = { read: "Read-only", worker: "Worker", admin: "Admin" };

// What each mode and the Auto switch actually grant, in the agent's own terms — the label alone
// ("Worker") does not tell a model what it may do. Read by the instruction file's managed block
// (folders.js channelSwitchesNote) and by each attempt's posture facts (runtime-access.js).
export const MODE_NOTES = Object.freeze({
  read: "read-only tools; anything else asks this conversation for approval first",
  worker: "shell commands and file writes inside this conversation's container",
  auto: "autonomous — permission prompts are auto-approved, so nothing stops to ask",
  admin: "every tool with permission prompts bypassed, for an admin author's live turns",
});
// Read-only only, said in every attempt's posture facts (runtime-access.js). A run asked to list
// and search files reached for a shell command first, which asks for approval in this mode
// (folders.js ASK_WITHOUT_SHELL), and named a file in an additional folder by the folder's name
// alone. Harness-neutral: "your own file tools", never a tool name. Not in the managed instruction
// block, whose worst case is held at its byte ceiling (test/folders-generator-paths.test.js).
export const READ_ONLY_FILE_TOOLS = "List, search and read files with your own file listing, search and read tools, not a shell command "
  + "(which asks for approval here), and name a file in an additional folder by its full path.";
// The same fact for a harness whose file tools ARE its shell (engine fact `readsFilesWithShell`):
// its read-only sandbox refuses writes, not reads, so read-only commands run without approval.
// Telling it "not a shell command" left it with no reader at all: a read-only review on it
// answered that no permitted file reader was exposed and audited nothing it could not see.
export const READ_ONLY_SHELL_READS = "List, search and read files with read-only shell commands: this attempt's read-only sandbox "
  + "refuses writes, not reads, so they run without approval. Run nothing that writes or changes state, and name a file in an "
  + "additional folder by its full path.";

export function autoNote(on) {
  return on ? "tool requests are automatically approved for every authorized member" : "tools outside the mode allowlist require approval";
}

export function channelMode(meta = {}) {
  if (meta.adminMode) return "admin";
  if (meta.allowBash || meta.autoMode) return "worker";
  return "read";
}

// Admin's documented non-admin fallback is Worker, including legacy Full access records.
export function normalizeModeMeta(meta = {}) {
  return meta?.adminMode ? { ...meta, allowBash: true } : meta;
}

export function authorModeMeta(meta, { isAdminAuthor = false, untrustedPrincipal = false } = {}) {
  const normalized = normalizeModeMeta(meta);
  return normalized.adminMode && isAdminAuthor && !untrustedPrincipal
    ? { ...normalized, cleanMode: false }
    : normalized;
}

// Transient posture for an admin-authenticated sudo thread, explicit sudo schedule, or submitted
// form continuing that task. Never persisted in channel metadata: saved flags are only requests,
// and run.js must re-establish current admin authority before adding this bundle on every turn.
export function sudoModeMeta(meta = {}) {
  return authorizeSudoRuntime({
    ...meta,
    sudoMode: true,
    adminMode: true,
    allowBash: true,
    autoMode: true,
    cleanMode: false,
    allowNetwork: true,
  });
}

// Called inside the atomic settings update; changing a base mode preserves Clean and Auto.
// Read-only clears Auto; enabling Auto on Read-only promotes it to Worker. A surface that submits
// its whole form (Slack Access, the admin API) sends the STORED Auto value beside the picked mode;
// that carried-over value is not a request, so beside Read-only only an Auto value that differs
// from the current one counts — turning Auto on in the same submission still selects Worker.
export function modeSettingsPatch(current = {}, { mode, autoMode, cleanMode } = {}, { isAdminUser = false, canEnableAdmin = isAdminUser } = {}) {
  const nextMode = mode || channelMode(current);
  if (!MODES.includes(nextMode)) throw new Error("Mode must be read, worker, or admin.");
  if (mode === "admin" && !canEnableAdmin) throw new Error("Only administrators can enable Admin mode.");
  const patch = mode ? { ...BASE_MODE_FLAGS[nextMode], profile: nextMode } : {};
  if (mode === "read") patch.autoMode = false;
  const carriedAuto = mode === "read" && autoMode === Boolean(current.autoMode);
  if (typeof autoMode === "boolean" && !carriedAuto) {
    patch.autoMode = autoMode;
    if (autoMode && nextMode === "read") Object.assign(patch, BASE_MODE_FLAGS.worker, { profile: "worker" });
  }
  if (typeof cleanMode === "boolean") patch.cleanMode = cleanMode;
  return patch;
}

// The channel's Allow-network switch as one of two honest words. "off" is a real state and must
// be SAID: the old label appended a suffix only when the switch was on, so every surface rendered
// "off" and "nobody ever configured it" identically — the one thing an operator (or the engine)
// cannot afford to guess about the network.
export function networkState(meta = {}) {
  return meta.allowNetwork ? "on" : "off";
}

// `detail` adds the honest caveat for the OFF state where the switch is only advisory for this
// channel (the legacy bridge mode, raw sockets, no egress service — engines/network-policy.js):
// there "off" is an instruction the engines are given, not a wall that stops them. With the egress
// proxy as the container's network it IS the wall, and no caveat is added. Compact by default —
// this rides the channel list — and detailed where someone is asking (`/mode`, `/status`).
export function networkLabel(meta = {}, { detail = false } = {}) {
  const state = networkState(meta);
  if (state === "off" && detail && !networkEnforcedFor({ meta })) return `network off (${NETWORK_ADVISORY_NOTE})`;
  return `network ${state}`;
}

export function modeLabel(meta = {}, opts = {}) {
  return [LABELS[channelMode(meta)], meta.autoMode ? "Auto" : "", meta.cleanMode ? "Clean" : "", networkLabel(meta, opts)].filter(Boolean).join(" · ");
}

// Informational /mode replies use the same live enforcement decision as the detailed label.
export function modeNetworkGuidance(meta = {}) {
  const prefix = "Network is a separate switch (channel settings, /network, or `change_setting` with `posture.network`). ";
  return prefix + (networkEnforcedFor({ meta })
    ? "The gateway proxy enforces it: off permits only engine endpoints and selected connectors; on permits public destinations. Private, loopback and cloud-metadata addresses are refused."
    : "For this container the switch is advisory, with no OS egress cutoff. The agent is instructed to follow it; legacy bridge or raw-network access is not blocked by this switch.");
}

// ── Capability profiles ───────────────────────────────────────────────────────
// A profile is a friendly preset that expands to a canonical bundle of the flags above — one
// dropdown instead of a grid of toggles. "custom" is the escape hatch: the stored flags are used
// verbatim (the UI unlocks every checkbox). The clean/network toggles stay orthogonal: a preset
// sets the four capability flags (adminMode/allowBash/autoMode/cleanMode); network is separate.
//
//   read   — read-only tools; anything riskier asks for approval (safest, default)
//   worker — Bash + file writes in the channel's container; still asks before unusual actions
//   auto   — autonomous: like worker but auto-approves and keeps going
//   full   — legacy Admin preset: bypass for admins, Worker fallback for members
//   lean   — bare model: no MCP servers, no skills, no favorites block (cheapest/fastest)
export const PROFILE_FLAGS = {
  read: { adminMode: false, allowBash: false, autoMode: false, cleanMode: false },
  worker: { adminMode: false, allowBash: true, autoMode: false, cleanMode: false },
  auto: { adminMode: false, allowBash: true, autoMode: true, cleanMode: false },
  full: { adminMode: true, allowBash: true, autoMode: false, cleanMode: false },
  admin: { adminMode: true, allowBash: true },
  lean: { adminMode: false, allowBash: false, autoMode: false, cleanMode: true },
};
export const PROFILES = [...MODES];

export const PROFILE_LABELS = {
  read: "Read-only",
  worker: "Worker",
  auto: "Autonomous",
  full: "Admin",
  admin: "Admin",
  lean: "Clean",
  custom: "Custom…",
};

// Example/help text shown under the dropdown, one line per profile (UI + /mode help).
export const PROFILE_HELP = {
  read: "Answers and reads files in this channel's folder. Can't edit or run commands; anything riskier asks you to approve. Safest.",
  worker: "Runs commands and edits files in this channel’s folder only. Enable Auto to approve tool requests automatically.",
  auto: "Like Worker but doesn't stop to ask — auto-approves and keeps going. For trusted, multi-step tasks.",
  admin: "Admins get all tools without approval prompts. Other members get Worker with the selected Auto and Clean options. Members stay in a separate project container. Settings → Container runtime → Admin channels can access the host home grants that home only to current admin authors; it does not grant host root access.",
  full: "Every tool, no permission prompts. Only works when an org admin sends the message; otherwise falls back to Worker behaviour. The channel container is still the boundary — unless the gateway's \"Admin channels can access the host home\" switch is on, in which case only current admin authors also reach the gateway user's whole home. Members retain a separate project container. Use only for trusted ops channels.",
  lean: "Bare model — no skills or connectors. Cheapest and fastest, but can't use HubSpot/Gmail/etc.",
  custom: "Set every capability yourself (mode, network, clean).",
};

// Legacy stored profile labels never hide the effective base mode or its independent options.
export function channelProfile(meta = {}) {
  return channelMode(meta);
}

// ── Who may talk ──────────────────────────────────────────────────────────────
// Authorization model (moved here from slack/app.js so it sits beside canManage — "who may talk"
// and "who may change settings" in one place). There are two kinds of people only: organization
// admins and approved users. Nobody else talks to the agent anywhere, whatever a channel's policy
// or list says; a person who is neither gets an admin-only card asking to approve them as a user
// (user-approval-requests.ts).
//  - DMs: admins + approved users (the channel access policy is channel-scoped).
//  - Channels honor the channel's access policy (channelAccessOf: meta.access, captured from the
//    gateway default at join; missing = "approved" for back-compat, and the retired "everyone"
//    reads as "approved"):
//      "approved" → admins + approved users   ·   "admins" → admins only   ·   "none" → nobody
//    ("none" is locked: only the named members below get in — even admins must be named.)
//  - The channel's NAMED MEMBERS (meta.allowedUsers — the stored name predates this model) have
//    ONE meaning: an admin or approved user on the list may use the agent in this channel whatever
//    its policy — the way into an "admins" or "none" channel. Under "approved" it changes nothing.
//    It never admits a person who is not an approved user. Never applies to DMs.
//  - A per-channel exclusion (meta.excludedUsers) takes a non-admin out of THIS channel, whatever
//    the list says.
// The HTTP run API's principal (an admin with no personal scope) — see config/api-principal.js.
export { API_PRINCIPAL, isApiPrincipal, agentPrincipal, isAgentPrincipal, agentPrincipalSlug } from "../config/api-principal.js";

export function isAuthorized(meta, authorId, isDM, { isAdminUser = false, isApprovedUser = false } = {}) {
  if (meta.workspaceLink) isDM = meta.workspaceLink.isDM === true;
  else if (typeof meta.workspacePolicyIsDM === "boolean") isDM = meta.workspacePolicyIsDM;
  // No policy and no list admits anyone who is neither an admin nor an approved user.
  if (!isAdminUser && !isApprovedUser) return false;
  if (isDM) return true;
  // A per-channel exclusion (meta.excludedUsers, the unticked "Use" box on Settings → Access) takes
  // an approved member out of THIS channel. Admins cannot be excluded, and a DM has no list.
  if (!isAdminUser && Array.isArray(meta.excludedUsers) && meta.excludedUsers.includes(authorId)) return false;
  if (Array.isArray(meta.allowedUsers) && meta.allowedUsers.includes(authorId)) return true;
  const access = channelAccessOf(meta);
  if (access === "none") return false;
  if (access === "admins") return isAdminUser;
  return true;
}

// Explain a failed authorization gate without confusing a channel restriction with the
// deployment's user approval. Called only after isAuthorized returned false. The author's facts
// (`authorId`, and whether they are an approved user or an admin) tell an approved person whom
// this conversation's own access settings leave out from a person who is not a user yet; without
// them the sentence is chosen from the conversation's policy alone.
export function authorizationDenialReason(meta, isDM, { authorId = "", isAdminUser = false, isApprovedUser = false } = {}) {
  if (meta.workspaceLink) isDM = meta.workspaceLink.isDM === true;
  else if (typeof meta.workspacePolicyIsDM === "boolean") isDM = meta.workspacePolicyIsDM;
  // The decisive rule isAuthorized applied first: an approved member taken out of this conversation.
  if (!isDM && authorId && isApprovedUser && !isAdminUser && Array.isArray(meta.excludedUsers) && meta.excludedUsers.includes(authorId)) {
    return "you're an approved ChannelGate user, but this conversation's Access settings leave you out. Ask an admin or one of its managers to let you use it again.";
  }
  if (!isDM && meta.access === "admins") return "this conversation is restricted to admins. Ask an admin to review its Access settings.";
  if (!isDM && meta.access === "none") return "this conversation is restricted to named members. Ask an admin to add you in its Access settings.";
  return "you're not approved to use ChannelGate yet. An admin can approve you in the Users settings.";
}

// The reply when a card was (or already is) posted for a refused author (access-requests.ts): the
// card is how they get in. `kind` "user" = the admin-only card that makes a person a ChannelGate
// user; otherwise the channel's own card for an approved user its policy does not admit. `denied`
// = a recent request was declined, so no new card was posted. `elsewhere` = the one pending card
// for this person waits in another conversation, so the reply says where it can be decided.
export function accessRequestReply(name, { kind = "", posted = false, pending = false, denied = false, elsewhere = false } = {}) {
  const who = name ? `${name}, ` : "";
  if (kind === "user") {
    if (denied) return `Sorry ${who}an admin recently declined a request to approve you as a ChannelGate user. Ask an admin directly if this was a mistake.`;
    const waiting = !pending ? "" : elsewhere
      ? " (the request is still waiting in the conversation where you first wrote to me; an organization admin can also decide it on the admin dashboard's Approvals page)"
      : " (the request is still waiting)";
    if (posted || pending) return `Sorry ${who}you're not a ChannelGate user yet. I've asked the organization's admins to approve you${waiting}. Send your message again once they approve it.`;
    return "";
  }
  if (denied) return `Sorry ${who}a channel manager recently declined your access request here. Ask them directly if this was a mistake.`;
  if (posted || pending) return `Sorry ${who}you're not allowed to use the agent in this channel yet. I've asked this channel's admins and managers to approve you${pending ? " (the request is still waiting)" : ""}. Send your message again once they approve it.`;
  return "";
}

// ── Who can manage a channel ──────────────────────────────────────────────────
// "Manage" authorizes the Slack Access page (mode, Full access, Clean, network, use/manage
// policy and named users). Engine permission bypass still requires an admin author. Governed by
// meta.manageAccess (a record without one reads "admins" — config/channel-settings.ts
// manageAccessOf), so existing
// channels are unchanged and relaxing it is strictly opt-in per channel:
//   - "admins"  → gateway admins only (default)
//   - "members" → any approved member (membership is implied by posting in the channel)
//   - "custom"  → only the users listed in meta.managers[]
// Individual MCP tools and /mode keep their narrower admin checks for Full access/network;
// work-dir remains admin-only. Ordinary Slack Settings tabs use agent authorization separately.
export function canManage(meta = {}, { authorId = "", isAdminUser = false, isApprovedUser = false } = {}) {
  if (isAdminUser) return true;
  const mode = manageAccessOf(meta);
  if (mode === "members") return Boolean(isApprovedUser);
  if (mode === "custom") return Array.isArray(meta.managers) && meta.managers.includes(authorId);
  return false;
}

// Whether this conversation is the person's OWN direct message: a direct message has one member
// and no Access page, so its owner decides what a manager decides in a channel (its shared
// connections, their own SSH access). A stored peer id means nothing outside a direct message.
export function ownsDirectMessage(meta, authorId) {
  return (meta?.isDM === true || meta?.type === "im") && Boolean(authorId) && Boolean(meta.dmUserId) && meta.dmUserId === authorId;
}
