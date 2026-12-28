// The agent's door to the settings layer (src/gateway/settings/): `list_settings` and
// `change_setting`, for the settings of the thread the turn runs in (what the thread runs on:
// harness, license, model and effort), for the settings of the CONVERSATION the turn runs in (its
// mode, Auto, network switch, skill model swap, approved harnesses, work folder, additional
// folders, Google Drive folder, VPN and agent directory profile), and for the requester's
// OWN settings (`personal.*`: reminders, summaries, reply mentions, voice auto-start and voice
// preferences). A personal change always targets the capability's author; its surface is private
// only in their own direct message, so a secret is never listed or accepted anywhere else.
//
// The scope of a change comes from the key's own definition (settingsToolScope): a setting a
// thread can hold is changed for this thread only (a conversation's default is a person's, on
// another door), `personal.*` for the author, and a setting only a conversation holds for this
// conversation.
//
// This file is a DOOR and decides nothing. It hands the layer three facts and words the answer:
//   - who is acting: the author of the signed capability, the principal kind the capability
//     makes it (a person, the run API, another channel's agent, or a person nobody vouched for)
//     and the run's signed origin;
//   - its admission: the capability's own channel-access check, which the layer runs again
//     directly before it writes;
//   - its surface: shared (a tool's answer lands in the thread).
// The conversation and the thread come from the capability alone. No argument names a
// conversation, a thread or a scope, so text a turn read cannot aim the tool somewhere else.
//
// The layer refuses everybody who is not a person the gateway vouched for (or the run API), and
// every run a person did not start and is not watching: a schedule, a background agent, a loop
// tick, a memory review, a meeting-transcript summary. None of that is decided again here.
//
// `change_setting` is in the control-plane gate (gateway-server.js), per key: a conversation's
// mode, Auto, network switch, approved harnesses and folders (work folder, additional folders,
// Drive folder) are an organization admin's to ask for, skill model swap, the VPN and the agent
// directory profile a manager's, everything else anyone's (the layer decides who may). Entering or
// leaving Admin mode, and adding or widening an additional folder, posts an organization admin's
// approval card; the click is applied by the daemon as a run with origin "approval", which this
// door hands to the layer as the approved card.
// Older tools that changed or showed one conversation setting, or one of the requester's own
// preferences or their personal Composio key, are retired names that point at these two
// (../tool-names.ts). Answers keep those tools' words: what a folder change mounts, the Drive
// link's read-only connection test, the VPN's status after the change, the saved profile.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Origin } from "../../gateway/origins.ts";
import { getComposioMode, getDriveSyncKeyEmail } from "../../config/settings.js";
import { networkEnforcedFor } from "../../engines/network-policy.js";
import { sanitizeAgentDirectoryProfile } from "../../gateway/agent-directory.js";
import { describeApprovedPolicy, describeChannelApprovedHarnesses } from "../../gateway/approved-harnesses.js";
import { channelVpnConfigured, getChannelVpnStatus, unconfiguredChannelVpnStatus } from "../../gateway/channel-vpn-control.js";
import { describeDriveSyncStatus, driveSyncBlockedBy, driveSyncStatusLine, type DriveSyncStatus } from "../../gateway/drive-status.ts";
import { parseDriveFolderId, testChannelSync } from "../../gateway/drivesync.js";
import { normalizeExtraFolders } from "../../gateway/extra-folders.js";
import { ownsDirectMessage } from "../../gateway/modes.js";
import { authorityRefusal, toolDoorRefusal } from "../../gateway/settings/authority.ts";
import { DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN } from "../../gateway/settings/directory.ts";
import { PERSONAL_COMPOSIO_LABEL, PERSONAL_COMPOSIO_TOKEN, PERSONAL_REPLY_MENTIONS, PERSONAL_VOICE_AUTO_START } from "../../gateway/settings/personal.ts";
import { POLICY_APPROVED_HARNESSES } from "../../gateway/settings/policy.ts";
import { POSTURE_AUTO, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP, READ_MODE_GUIDANCE, parseSwitch } from "../../gateway/settings/posture.ts";
import { SETTINGS } from "../../gateway/settings/registry.ts";
import { RUNTIME_HARNESS, harnessListText, offeredHarnesses } from "../../gateway/settings/runtime.ts";
import * as settings from "../../gateway/settings/service.ts";
import type { AuthorityRule, DoorContext, SettingActor, SettingOutcome, SettingRefusal, SettingScope, SettingTarget, SettingValue, SettingView } from "../../gateway/settings/types.ts";
import { VPN_ENABLED, type VpnStatus } from "../../gateway/settings/vpn.ts";
import { isSessionStaysNote } from "../../gateway/settings/wording.ts";
import { WORKSPACE_DRIVE_FOLDER, WORKSPACE_EXTRA_FOLDERS, WORKSPACE_WORK_DIR } from "../../gateway/settings/workspace.ts";
import { audience } from "../tool-audience.ts";

// What `change_setting` says about a person's own Composio key. Where Composio runs in SDK mode
// nobody has one (settings/personal.ts refuses it there), so the run is told that instead of the
// direct-message procedure: an agent that answered from this description alone sent a person to
// their direct message with a key that is refused there too (QA-0925).
const COMPOSIO_KEY_PERSONAL =
  "`personal.composioToken`: their own personal Composio key (x-consumer-api-key, their `composio-user` identity) so their messages can use their Composio tools. "
  + "IMPORTANT: it is accepted only in their own direct message with you, never in a shared conversation; tell them to DELETE the message containing the key right after — it stays readable in the chat history until they do. "
  + "An empty value removes their key (anywhere). The key is never shown back. ";
const COMPOSIO_KEY_SDK = "`personal.composioToken`: NOT used on this gateway. Composio runs in SDK mode here: each person's Composio session is created automatically and nobody has a personal key. "
  + "Never ask for a Composio key and never tell a person to send one, in a direct message or anywhere else; when someone pastes one, say it is not needed here and tell them to DELETE that message. ";
const composioKeyGuidance = (): string => ((getComposioMode as () => string)() === "sdk" ? COMPOSIO_KEY_SDK : COMPOSIO_KEY_PERSONAL);

const PERSONAL_PREFIX = "personal.";

type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
/** What these tools read of the per-run context (src/mcp/gateway-server.js ctxFromClaims). */
export interface SettingsToolContext {
  channelId: string;
  slug: string;
  createdBy: string;
  threadKey: string;
  settingsThreadKey?: string;
  origin: string;
  toolset: string;
  principalTrusted: boolean;
  apiPrincipal?: boolean;
  agentPrincipal?: boolean;
  requireChannelAccess: () => Promise<boolean>;
  /** The gate's own standing checks (gateway-server.js): who may ask for a conversation's setting at all. */
  requireAdmin?: () => Promise<boolean>;
  requireManage?: () => Promise<boolean>;
  /** The conversation's record: whether it is the author's own direct message decides the surface of a personal change. */
  loadMeta?: () => Promise<Record<string, unknown> | null>;
  /** The capability re-checked at the call (gateway-server.js), for the VPN status an SSH session reads. */
  verifyCapability?: () => { ok?: boolean } | Promise<{ ok?: boolean }>;
  /** The daemon's IPC: the last Drive sync pass of this conversation (`drivesync`), when it is reachable. */
  daemon?: { available(kind: string): boolean; call(kind: string, body: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown> } | null;
  /** The VPN control the status after a change is read from (../../gateway/channel-vpn-control.js; a test hands its own). */
  vpnControl?: { getStatus(channelId: string): Promise<VpnStatus> };
  /** The read-only Drive connection test a new link runs (../../gateway/drivesync.js testChannelSync; a test hands its own). */
  testDriveSync?: (link: { syncDriveFolder: string }) => Promise<{ ok: boolean; output?: string }>;
  text: (message: string) => Reply;
}
/** The two service functions the tools call (a test hands over a service of its own). */
export type SettingsToolService = Pick<settings.SettingsService, "describeSettings" | "changeSettings" | "prepareSettingsChange">;

const NO_ACCESS = "The person this turn runs for no longer has access to this conversation.";
export const NO_ORIGIN = "Settings can be reached only from a turn the gateway started: this run carries no origin.";
// Said when the layer did not see the thread working (it then says so itself, in `notes`): the
// turn that called this tool is running either way.
const NEXT_MESSAGE = "It applies from the next message in this thread: the turn that is running now finishes on what it started with.";
const PINNED = "The harness is now this thread's own choice: a turn here is no longer answered by the other harness when this one fails. `default` as the value removes it.";

/** Who acts through the tool door: the capability's author, as the kind of principal the capability makes it. */
export function settingsToolActor(ctx: SettingsToolContext): SettingActor {
  const principal: SettingActor["principal"] = ctx.agentPrincipal ? "agent" : ctx.apiPrincipal ? "api" : "person";
  // A person the gateway did not vouch for stays a person, untrusted: the layer gives them nothing.
  return { accountId: ctx.createdBy, principal, trusted: ctx.principalTrusted === true, origin: ctx.origin as Origin };
}

export function settingsToolDoor(ctx: SettingsToolContext): DoorContext {
  return {
    door: "tool", source: "mcp", surface: "shared",
    actor: settingsToolActor(ctx),
    admission: async () => { if (!(await ctx.requireChannelAccess())) throw new Error(NO_ACCESS); },
  };
}

/**
 * The same door for the author's OWN settings (src/gateway/settings/personal.ts). The answer of a
 * tool lands in the conversation, so the surface is private only in the author's own direct
 * message: anywhere else a secret is neither listed nor accepted (a removal still is).
 */
export async function personalToolDoor(ctx: SettingsToolContext): Promise<DoorContext> {
  const meta = ctx.loadMeta ? await ctx.loadMeta() : null;
  return { ...settingsToolDoor(ctx), surface: (ownsDirectMessage as (meta: unknown, authorId: string) => boolean)(meta, ctx.createdBy) ? "private" : "shared" };
}

const isPersonalKey = (key: string): boolean => key.startsWith(PERSONAL_PREFIX);

/**
 * The scope this door changes a key at, from the key's own definition: a setting a thread can
 * hold is this thread's (the tool never changes a conversation's default of it), `personal.*` is
 * the author's own, and a setting only a conversation holds (its mode, Auto, network, skill model
 * swap, approved harnesses) is this conversation's. An unknown key is asked at thread scope and
 * refused there as unknown.
 */
export function settingsToolScope(key: unknown): Extract<SettingScope, "thread" | "channel" | "person"> {
  const name = String(key ?? "");
  if (isPersonalKey(name)) return "person";
  const scopes = SETTINGS.get(name)?.scopes || [];
  return !scopes.includes("thread") && scopes.includes("channel") ? "channel" : "thread";
}

/**
 * Who may ASK for a change of a conversation's setting through the agent: the control-plane gate's
 * authz per key (gateway-server.js), the standing the single-setting tools these keys replace each
 * required — an organization admin for the mode, Auto, the network, the approved harnesses, the
 * work folder, the additional folders and the Drive folder; the channel's managers for skill
 * swapping, the VPN and the agent directory profile. "any" for every other key: the settings layer
 * decides.
 */
const CONVERSATION_SETTING_AUTHZ: Readonly<Record<string, "admin" | "manage">> = Object.freeze({
  [POSTURE_MODE]: "admin", [POSTURE_AUTO]: "admin", [POSTURE_NETWORK]: "admin", [POLICY_APPROVED_HARNESSES]: "admin", [POSTURE_SKILL_SWAP]: "manage",
  [WORKSPACE_WORK_DIR]: "admin", [WORKSPACE_EXTRA_FOLDERS]: "admin", [WORKSPACE_DRIVE_FOLDER]: "admin",
  [VPN_ENABLED]: "manage", [DIRECTORY_DESCRIPTION]: "manage", [DIRECTORY_EXAMPLES]: "manage", [DIRECTORY_HIDDEN]: "manage",
});
export function conversationSettingAuthz(key: unknown): "admin" | "manage" | "any" {
  const name = String(key ?? "");
  return Object.hasOwn(CONVERSATION_SETTING_AUTHZ, name) ? CONVERSATION_SETTING_AUTHZ[name] : "any";
}
async function mayAsk(ctx: SettingsToolContext, key: string): Promise<"admin" | "manage" | null> {
  const tier = conversationSettingAuthz(key);
  if (tier === "any") return null;
  const passes = tier === "admin" ? ctx.requireAdmin : ctx.requireManage;
  return passes && (await passes()) ? null : tier;
}
/** The settings layer's rule the gate's check stands for: an organization admin, or the setting's own rule for a manager's key. */
function gateRule(key: string): AuthorityRule {
  if (conversationSettingAuthz(key) === "admin") return "admin";
  return SETTINGS.get(key)?.authority("channel", { from: "", to: "" }) || "manager";
}
/** The layer's words for that rule, judged on the conversation's stored record (authority.ts authorityRefusal). */
const gateRuleRefusal = (key: string, meta: Record<string, unknown> | null): string =>
  authorityRefusal(gateRule(key), meta as Parameters<typeof authorityRefusal>[1]);

/**
 * Why a caller the control-plane gate refuses for a conversation setting (gateway-server.js, the
 * per-key check above) may not change it, in the settings layer's own words — what every other
 * door says. The gate's decision stays its own (it is asked first so that nobody it refuses sees
 * an approval card); only the words come from here. The layer is asked for this very change on
 * this door, judged as if an approval card had been clicked, so a card's own authority refuses
 * rather than the card. Where the layer would not refuse this change for its authority (a value
 * the conversation already has), its words for the rule the gate stands for.
 */
export async function conversationSettingRefusal(ctx: SettingsToolContext, key: unknown, value: unknown, service: Pick<SettingsToolService, "prepareSettingsChange"> = settings): Promise<string> {
  if (!ctx.origin) return NO_ORIGIN;
  const door = conversationToolDoor(ctx);
  const shut = toolDoorRefusal(door);
  if (shut) return shut;
  const name = String(key ?? "");
  try {
    const prepared = await service.prepareSettingsChange({ target: settingsToolConversation(ctx), scope: "channel", changes: [{ key: name, value: value as SettingValue }] }, { ...door, cardApproved: true });
    if ("refusal" in prepared && (prepared.refusal.code === "authority" || prepared.refusal.code === "door")) return refusalText(prepared.refusal);
  } catch { /* the words below */ }
  return gateRuleRefusal(name, ctx.loadMeta ? await ctx.loadMeta() : null);
}

/** The thread the capability was signed for, and nothing a caller chose. */
export const settingsToolTarget = (ctx: SettingsToolContext): SettingTarget =>
  ({ channelId: ctx.channelId, slug: ctx.slug, sessionKey: ctx.settingsThreadKey || ctx.threadKey });

/** The conversation the capability was signed for, and nothing a caller chose. */
export const settingsToolConversation = (ctx: SettingsToolContext): SettingTarget => ({ channelId: ctx.channelId, slug: ctx.slug });

/**
 * The tool door for a conversation's settings. A run with origin "approval" is the daemon applying
 * a saved approval card after a person's click (src/server.js): that click is the card the layer
 * asks for (entering or leaving Admin mode), and it is the only run this door says so of.
 */
export const conversationToolDoor = (ctx: SettingsToolContext): DoorContext =>
  ({ ...settingsToolDoor(ctx), ...(ctx.origin === "approval" ? { cardApproved: true } : {}) });

// What the list says of a setting in its own words, where the layer's line is only ids.
const SAID: Record<string, (view: SettingView) => string> = {
  [POLICY_APPROVED_HARNESSES]: (view) => `${view.label}: ${(describeApprovedPolicy as (policy: unknown) => string)(view.value === "all" ? null : view.value)}`,
};

function listed(view: SettingView, refusedByGate: string | null = null): string {
  // Somebody the gate refuses for this key is offered nothing, not even a card to ask for; the
  // layer's own reason is kept, and where it has none the layer's words for the gate's rule.
  if (refusedByGate !== null) view = { ...view, editable: false, options: (view.options || []).filter((option) => !option.card), reason: view.editable || !view.reason ? refusedByGate : view.reason };
  // The stored value is said already; a value only an approval card accepts is marked.
  const choices = (view.options || []).filter((option) => !option.locked)
    .map((option) => `${option.label && option.label !== option.value ? `${option.value} (${option.label})` : option.value}${option.card ? " [approval card]" : ""}`);
  // Nothing but a card would change it: that is how, not a refusal.
  const byCard = !view.editable && (view.options || []).some((option) => option.card) && (view.options || []).every((option) => option.card || option.locked);
  const said = SAID[view.key]?.(view) || view.said;
  // What the value does not say (the default folder it stands for, whether a Drive sync is armed, the VPN's state).
  const detail = view.detail ? ` ${view.detail}${/[.!?]$/.test(view.detail) ? "" : "."}` : "";
  return `- \`${view.key}\` — ${said}.${detail}${choices.length ? ` Choices: ${choices.join(", ")}.` : ""}${view.editable ? "" : byCard ? ` ${view.reason}` : ` Not changeable from here: ${view.reason}`}`;
}

// What a conversation's change says, in the words the single-switch tools answered with.
const MODE_SAID: Record<string, string> = {
  admin: "Admin mode ON — admin authors bypass engine tool permission prompts inside this channel's container; non-admins retain restricted tools. Resolved mounts still apply, including the optional operator-home grant. Effective next message.",
  "admin-off": "Admin mode OFF — this channel is back to the restricted tool allowlist (effective on the next message).",
  worker: "Bash + file edits ON inside this channel's container; resolved mounts and separate network policy still apply. Effective next message.",
  read: "Bash preset OFF — read-only tool policy applies when no other mode enables writes. Effective next message.",
};
const SWITCH_SAID: Record<string, [on: string, off: string]> = {
  [POSTURE_AUTO]: ["Auto mode ON — engine tool prompts auto-approved and workspace writable inside the channel's container. Control-plane sign-offs still require a human decision. Effective next message.",
    "Auto mode OFF — back to asking for approval on tool permissions (effective on the next message)."],
  [POSTURE_SKILL_SWAP]: ["Skill engine/model swapping ON — a skill with a preferred model switches the turn to it when used (a person's pin still wins).",
    "Skill engine/model swapping OFF — skills run on the conversation's configured model."],
};
function networkSaid(on: boolean, enforced: boolean): string {
  if (on) return `Network ON — public internet allowed, with no domain allowlist${enforced ? " (through the egress proxy: private and loopback destinations require organization-admin approval for the exact host and port; cloud-metadata addresses stay blocked)" : ""}. Effective on the next request.`;
  return enforced
    ? "Network OFF — enforced by the egress proxy: only the engine endpoints and this channel's selected connectors are reachable. Effective on the next request."
    : "Network OFF — policy instructs the engine not to use the network; for this channel it is advisory, not an egress cutoff (legacy bridge egress or rawNetwork). Effective next message.";
}
// ── The conversation's folders, Drive folder, VPN and agent profile, in the words of the tools
//    that changed them one by one before 0.7.3 (get/set/clear_channel_workdir, the additional
//    folder tools, the Drive folder tools, set_channel_vpn, set_channel_agent_profile).
type Folder = { path: string; mode: "rw" | "ro" };
/** The additional folders as the setting reads them: one `rw <path>` or `ro <path>` per line. */
const folderList = (text: unknown): Folder[] => String(text ?? "").split("\n").filter(Boolean)
  .map((line) => ({ mode: line.startsWith("ro ") ? "ro" : "rw", path: line.replace(/^(?:rw|ro) /, "") }));
const modeWords = (mode: Folder["mode"]): string => (mode === "ro" ? "read-only" : "read-write");
const NO_FOLDERS = "This channel mounts no additional folders. Its container sees only its working folder, clean workspace and artifacts.";
const DEFAULT_WORK_DIR = "This channel uses the default gateway working folder (~/ChannelGate/<platform>/<channel>).";

function workDirSaid(to: string, meta: Record<string, unknown> | null): string {
  if (!to) return "Reverted to the default gateway working folder (on the next message).";
  const linked = (meta?.workspaceLink as { name?: string } | undefined)?.name;
  return `This channel now runs in:\n${to}\n${linked ? `Shared setup is linked to ${linked}; edit shared settings there. Harness and model remain independent.\n` : ""}`
    + "Active on the next message. (Dangerous tools still also require admin mode + an admin author.)";
}

function foldersSaid(from: unknown, to: unknown): string {
  const before = folderList(from), after = folderList(to);
  const lines: string[] = [];
  for (const entry of after) {
    const was = before.find((old) => old.path === entry.path);
    if (!was || was.mode !== entry.mode) lines.push(`${entry.path} is now mounted into this channel's container (${modeWords(entry.mode)}) at the same path. Active on the next message, which recreates the container.`);
  }
  for (const entry of before) {
    if (!after.some((kept) => kept.path === entry.path)) lines.push(`${entry.path} is no longer mounted into this channel's container (on the next message).`);
  }
  return lines.join("\n");
}

/** Linking a Drive folder: the old tool's sentences, the service account to share it with, and a read-only connection test. */
async function driveLinkedSaid(link: string, ctx: SettingsToolContext): Promise<string> {
  if (!link) return "Unlinked — this channel's Google Drive sync is off (on the next sweep). The existing Drive/ folder is left as-is.";
  const email = String((getDriveSyncKeyEmail as () => string)() || "").trim();
  // The same read-only check the admin dashboard's Test button runs: the service account
  // authenticates AND can see the folder. Never fails the change; a failed test means the answer
  // never promises a sync it cannot make.
  let tested: string;
  let failed = false;
  try {
    const test = await (ctx.testDriveSync || (testChannelSync as NonNullable<SettingsToolContext["testDriveSync"]>))({ syncDriveFolder: link });
    failed = !test.ok;
    tested = test.ok ? "✔️ Connection test passed — the service account can see the folder." : `⚠️ Connection test failed:\n${test.output || ""}`;
  } catch (error) {
    tested = `⚠️ Couldn't run the connection test: ${error instanceof Error ? error.message : String(error)}`;
  }
  const id = (parseDriveFolderId as (link: string) => string | null)(link);
  const lines = [failed
    ? `Linked this channel to Google Drive folder id ${id}. Once the sync account can open it, it syncs with the whole channel folder (agent instructions, memory and secrets stay local; add exclusions in .driveignore).`
    : `Linked this channel to Google Drive folder id ${id}. It syncs with the whole channel folder on the next sweep (agent instructions, memory and secrets stay local; add exclusions in .driveignore).`];
  if (email) lines.push(`Make sure the folder is shared (Editor) with the service account: ${email}`);
  lines.push(tested);
  lines.push(driveSyncStatusLine(failed
    ? { blocked: `the connection test passes (share the folder (Editor) with ${email || "the sync service account"} or correct the folder id)` }
    : {}));
  return lines.join("\n");
}

/** What the daemon's last Drive sync pass of this conversation did (and what must be fixed before it can sync), or "" when the daemon is not reachable. */
async function lastDrivePass(ctx: SettingsToolContext): Promise<{ said: string; blocked: string }> {
  try {
    if (!ctx.daemon?.available("drivesync")) return { said: "", blocked: "" };
    const answer = await ctx.daemon.call("drivesync", { action: "status", slug: ctx.slug }) as { status?: DriveSyncStatus } | null;
    return { said: describeDriveSyncStatus(answer?.status), blocked: driveSyncBlockedBy(answer?.status) };
  } catch {
    return { said: "", blocked: "" };
  }
}

/** The VPN's status as its control reports it (never a profile or a secret), or null. */
async function vpnStatus(ctx: SettingsToolContext, meta: Record<string, unknown> | null): Promise<VpnStatus | null> {
  if (!(channelVpnConfigured as (meta: unknown) => boolean)(meta)) return (unconfiguredChannelVpnStatus as (meta: unknown) => VpnStatus | null)(meta);
  try {
    return await (ctx.vpnControl || { getStatus: getChannelVpnStatus as (channelId: string) => Promise<VpnStatus> }).getStatus(ctx.channelId);
  } catch {
    return null;
  }
}
const VPN_UNREADABLE = "VPN status is unavailable. Ask an administrator to check the service.";

const PROFILE_SAVED = "Agent profile saved for this channel. Discovery uses it on the next lookup.";
const profileOf = (meta: Record<string, unknown> | null): unknown => (sanitizeAgentDirectoryProfile as (value: unknown) => unknown)(meta?.agentDirectory);
const DIRECTORY_KEYS = new Set([DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN]);

/** The sentence for the setting that was asked for, from where it ended up. */
async function conversationSaid(outcome: SettingOutcome, ctx: SettingsToolContext): Promise<string> {
  const to = outcome.to as SettingValue;
  if (outcome.key === WORKSPACE_WORK_DIR) return workDirSaid(String(to ?? ""), ctx.loadMeta ? await ctx.loadMeta() : null);
  if (outcome.key === WORKSPACE_EXTRA_FOLDERS) return foldersSaid(outcome.from, to) || `${outcome.said}.`;
  if (outcome.key === WORKSPACE_DRIVE_FOLDER) return driveLinkedSaid(String(to ?? ""), ctx);
  if (DIRECTORY_KEYS.has(outcome.key)) return `${PROFILE_SAVED}\n${JSON.stringify(profileOf(ctx.loadMeta ? await ctx.loadMeta() : null))}`;
  // Leaving Admin mode says so, whichever mode it lands on (Worker, or Read-only with no shell or Auto).
  if (outcome.key === POSTURE_MODE) return MODE_SAID[outcome.from === "admin" && to !== "admin" ? "admin-off" : String(to)] || `${outcome.said}.`;
  if (outcome.key === POSTURE_NETWORK) return networkSaid(to === true, (networkEnforcedFor as (target: unknown) => boolean)({ meta: (ctx.loadMeta ? await ctx.loadMeta() : null) || {} }));
  if (outcome.key === POLICY_APPROVED_HARNESSES) return `Approved for this channel: ${(describeApprovedPolicy as (policy: unknown) => string)(to === "all" ? null : to)}. Applies to future engine launches, including fallback.`;
  const words = SWITCH_SAID[outcome.key];
  return words ? words[to === true ? 0 : 1] : `${outcome.said}.`;
}

// What a change of one of the requester's own settings says, in the words the older tools answered with.
const PERSONAL_SAID: Record<string, (on: boolean) => string> = {
  [PERSONAL_REPLY_MENTIONS]: (on) => `Automatic reply mentions are now ${on ? "on" : "off"} for you. This applies to following replies outside DMs.`,
  [PERSONAL_VOICE_AUTO_START]: (on) => `Voice auto-start is now ${on ? "on" : "off"} for you. ${on ? "Reply with a voice clip in a thread where I answered last and I start without a mention." : "Mention me or react 🤖 to start on a voice clip."}`,
};
// A personal Composio key arrives inside a chat message, so it sits in that conversation's history
// (and search) until the person deletes the message: whatever the answer, a pasted key is followed
// by this. The key itself is never said back, not even a masked tail.
const DELETE_THE_MESSAGE = "\n⚠️ Now DELETE the message that contained the token — it stays readable in the chat history (and search) until you do.";
// The words for a refusal of somebody who is not a person the gateway vouched for (an API run,
// another conversation's agent, a turn nobody typed): the layer refuses them, this says why.
const NO_VERIFIED_PERSON = "No verified user context — your own settings and personal keys can only be changed from your own chat message.";
const COMPOSIO_SAVED = "✅ Saved your Composio token. It'll be used for your messages.";
const COMPOSIO_REMOVED = "🗑️ Removed your Composio token.";

function refusalText(refusal: SettingRefusal): string {
  const detail = refusal.detail;
  // The licenses a person may choose between, when the name that was given fits none of them.
  const licenses = detail?.kind === "license-unknown" && detail.licenses.length ? ` Licenses here: ${detail.licenses.map((item) => `${item.label} (${item.id})`).join("; ")}.` : "";
  return `${refusal.text}${licenses}`;
}

const NOT_SET_UP = "Channel isn't set up yet — send a normal message first.";

// The toolset of a session over SSH (SSH_TOOLSET in ../gateway-server.js, which imports this file).
const SSH_TOOLSET = "ssh";

/**
 * A session over SSH has no thread a person is watching: the settings layer reads and changes
 * nothing for it. What it could read before the single-setting tools merged stays readable under
 * the new name, with no origin needed, in those tools' words: the conversation's approved
 * harnesses (for an organization admin with every entry that can be approved, as
 * `get_channel_approved_harnesses` answered), its work folder, additional folders and Drive folder
 * (`get_channel_workdir`, `list_channel_folders`, `get_channel_drive_folder`) and, for somebody
 * who still has access to the conversation, its VPN status (`get_channel_vpn_status`).
 */
function registerSshListing(server: McpServer, ctx: SettingsToolContext): void {
  server.registerTool("list_settings", audience("everyone", {
    description: "Show which harnesses and licenses THIS conversation may run on — its approved harnesses (for an organization admin also every entry that can be approved) — "
      + "then its work folder, the additional host folders mounted beside it, its Google Drive sync folder and its VPN status (never secrets or profiles). "
      + "In an SSH session settings are only read: they are changed from a chat turn in the conversation (`change_setting`) or its Settings. Changes nothing.",
    inputSchema: {},
  }), async () => {
    const meta = ctx.loadMeta ? await ctx.loadMeta() : null;
    const lines = [(describeChannelApprovedHarnesses as (meta: unknown, options: { isAdmin: boolean }) => string)(meta, { isAdmin: ctx.requireAdmin ? await ctx.requireAdmin() : false })];
    const workDir = String(meta?.workDir || "").trim();
    lines.push(workDir ? `This channel runs in: ${workDir}` : DEFAULT_WORK_DIR);
    const folders = (normalizeExtraFolders as (value: unknown) => Folder[])(meta?.extraFolders);
    lines.push(folders.length ? `Additional folders mounted into this channel's container:\n${folders.map((entry) => `• ${entry.path} — ${modeWords(entry.mode)}`).join("\n")}` : NO_FOLDERS);
    const link = String(meta?.syncDriveFolder || "").trim();
    if (!link) lines.push(`No Google Drive folder is linked to this channel (sync off).\n${driveSyncStatusLine({ linked: false })}`);
    else {
      const id = (parseDriveFolderId as (link: string) => string | null)(link);
      const last = await lastDrivePass(ctx);
      lines.push(`This channel syncs with: ${link}${id ? ` (folder id ${id})` : ""}\nSynced with the whole channel folder (agent instructions, memory, secrets and anything in .driveignore stay local).\n${driveSyncStatusLine({ blocked: last.blocked })}${last.said ? `\n${last.said}` : ""}`);
    }
    // The VPN's status needs the capability and current access, as its own tool asked.
    const vpnAccess = (await ctx.verifyCapability?.())?.ok === true && await ctx.requireChannelAccess();
    if (vpnAccess) {
      const status = await vpnStatus(ctx, meta);
      lines.push(`VPN: ${status ? JSON.stringify(status) : VPN_UNREADABLE}`);
    }
    lines.push(SSH_READ_ONLY);
    return ctx.text(lines.join("\n\n"));
  });
}
const SSH_READ_ONLY = "Settings are only read in an SSH session: change them from a chat turn in this conversation (`change_setting`) or in its Settings.";

export function register(server: McpServer, ctx: SettingsToolContext, service: SettingsToolService = settings): void {
  if (ctx.toolset === SSH_TOOLSET) return registerSshListing(server, ctx);
  // The reduced surfaces have no thread a person is watching.
  if (ctx.toolset !== "full") return;
  const refused = (message: string, after = ""): Reply => ({ ...ctx.text(`🚫 ${message} Nothing was changed.${after}`), isError: true });
  const vpnSaid = async (value: unknown, changed: boolean, notes: readonly string[]): Promise<string> => {
    let on = false;
    try { on = parseSwitch(value); } catch { /* the layer accepted it: a switch */ }
    const status = await vpnStatus(ctx, ctx.loadMeta ? await ctx.loadMeta() : null);
    // The status below says where the VPN is when the request moved nothing.
    const head = changed ? `✅ VPN ${on ? "on" : "off"} requested.` : "Nothing changed for this conversation's VPN.";
    return `${[head, ...notes].join(" ")}\n${status ? JSON.stringify(status) : VPN_UNREADABLE}`;
  };

  server.registerTool("list_settings", audience("everyone", {
    description: `Show what THIS thread runs on: harness (the coding agent: ${harnessListText(offeredHarnesses())}), license (only when the harness has several here), model and effort; `
      + "then the settings of THIS conversation: its mode (read, worker, admin), Auto, network switch, skill model swap and approved harnesses (for an organization admin with every entry that can be approved), "
      + "its work folder (`workspace.workDir`), the additional host folders mounted beside it with read-write or read-only (`workspace.extraFolders`), the Google Drive folder synced with it and the last sync pass (`workspace.driveFolder`), "
      + "where a VPN service is prepared for it its VPN with its status and missing secret names, never secrets or profiles (`vpn.enabled`), and its agent directory profile (`directory.description`, `directory.examples`, `directory.hidden`); "
      + "then the requester's OWN settings (reminders, summaries, reply mentions, voice auto-start and preferences, and only in their own direct message whether their personal Composio key is set) — "
      + "each with its key, its current value, where an inherited value comes from, the choices `change_setting` accepts, and why one cannot be changed by this requester. "
      + "Use it when someone asks which model, harness or effort this thread uses, which mode, network, folders, Drive folder or VPN this conversation has, and before `change_setting` to read the exact choices. Changes nothing.",
    inputSchema: {},
  }), async () => {
    if (!ctx.origin) return ctx.text(NO_ORIGIN);
    const door = settingsToolDoor(ctx);
    let views: SettingView[];
    try {
      views = await service.describeSettings(settingsToolTarget(ctx), door, { scope: "thread" });
    } catch (error) {
      if (error instanceof settings.SettingsReadRefused) return ctx.text(error.refusal.text);
      throw error;
    }
    if (!views.length) return ctx.text(toolDoorRefusal(door) || "No setting of this thread can be shown to this run.");
    // A setting that lists no choice has nothing to choose here (the license of a harness with one license).
    const shown = views.filter((view) => !(view.options && !view.options.length));
    // The conversation's own settings, each with what this requester may choose through the agent.
    let conversation: SettingView[] = [];
    try {
      conversation = await service.describeSettings(settingsToolConversation(ctx), conversationToolDoor(ctx), { scope: "channel", onRequest: true });
    } catch (error) {
      if (!(error instanceof settings.SettingsReadRefused)) throw error;
    }
    // The author's own settings: the layer lists only those this door may show (none for anyone
    // but a person the gateway vouched for; a secret only in their own direct message).
    let own: SettingView[] = [];
    try {
      // The Composio label is not the agent's to set (it only goes with a removed key): not offered.
      own = (await service.describeSettings({}, await personalToolDoor(ctx), { scope: "person" })).filter((view) => view.key !== PERSONAL_COMPOSIO_LABEL);
    } catch (error) {
      if (!(error instanceof settings.SettingsReadRefused)) throw error;
    }
    const conversationLines: string[] = [];
    const stored = conversation.length && ctx.loadMeta ? await ctx.loadMeta() : null;
    for (const view of conversation) {
      const line = listed(view, (await mayAsk(ctx, view.key)) ? gateRuleRefusal(view.key, stored) : null);
      // A linked Drive folder also says what the daemon's last sync pass did.
      // A last pass that could not open the folder replaces the readiness line's promise of a sync.
      const pass = view.key === WORKSPACE_DRIVE_FOLDER && view.value ? await lastDrivePass(ctx) : { said: "", blocked: "" };
      const shownLine = pass.blocked ? line.replace(driveSyncStatusLine(), driveSyncStatusLine({ blocked: pass.blocked })) : line;
      conversationLines.push(pass.said ? `${shownLine} ${pass.said}` : shownLine);
    }
    return ctx.text(`Settings of this thread:\n${shown.map((view) => listed(view)).join("\n")}\n`
      + "Change one with `change_setting` (`key`, `value`); the value `default` removes this thread's own choice so it follows the conversation again. "
      + "A change applies from the next message in this thread."
      + (conversation.length ? `\n\nSettings of this conversation (every thread here):\n${conversationLines.join("\n")}\nChange one with \`change_setting\` too (a switch takes on or off).` : "")
      + (own.length ? `\n\nYour own settings (yours only, in every conversation):\n${own.map((view) => listed(view)).join("\n")}\nChange one with \`change_setting\` too.` : ""));
  });

  server.registerTool("change_setting", audience("everyone", {
    description: `Change ONE setting when the person asked for it in their message. For THIS thread: \`runtime.harness\` (${offeredHarnesses().join(", ")}), \`runtime.license\` `
      + "(a license name or id from `list_settings`, several separated by commas, or `any`), `runtime.model` (a model name of the harness) or `runtime.effort` (a level). "
      + "The value `default` removes this thread's own choice. To move to another harness AND a model of it, change the harness first, then the model. "
      + "The change applies from the NEXT message in this thread (the running turn finishes on what it started with), and a harness set here is a pin: "
      + "that thread is no longer answered by the other harness on failure. It never changes another thread or the conversation's default harness, license, model or effort. "
      + "For THIS conversation (organization admins; skill model swap also the conversation's managers): `posture.mode` (read, worker, admin — entering or leaving admin posts an organization admin's approval card), "
      + "`posture.auto`, `posture.network` (on/off) and `posture.skillSwap` (on/off), and `policy.approvedHarnesses` (Enterprise: `all`, or entries from `list_settings` separated by commas). "
      + "Network: for ordinary proxy-mode containers on permits internet use (any public host, no domain allowlist) and off limits the conversation to the engine endpoints and its selected connectors; "
      + "the gateway's egress proxy enforces it. Legacy open-bridge egress or rawNetwork makes it advisory, and in /sudo direct-host threads it is advisory, with no OS-level egress cutoff. "
      + "Raw protocols tunnelled through the proxy remain subject to this policy. Private and loopback addresses are refused unless an organization admin approved that exact host and port for this channel; "
      + "cloud-metadata addresses are always refused. It grants no host credential files or mounts. "
      + `${READ_MODE_GUIDANCE} `
      + "Mode and Auto: admin lets admin authors bypass engine tool permission prompts inside this conversation's container while non-admins keep restricted tools; "
      + "Auto auto-approves engine tool prompts and enables workspace writes. Neither adds a mount: the container stays the filesystem and process boundary, "
      + "and while the operator's separate gateway-wide Full-access home switch is on, qualifying Admin-mode channels also mount the operator's home (masked credential stores; use the current resolved mount facts). "
      + "Explicit control-plane sign-offs (approval cards) still need their authorized human decision under Auto. "
      + "Where this conversation's agent works (organization admins): `workspace.workDir` is an ABSOLUTE path to an existing directory inside the allowed root, never one of the gateway's own trees, "
      + "that the agent reads and writes instead of the default gateway folder (`none` goes back to the default); it takes effect on the next message, and dangerous tools still also need Admin mode and an admin author. "
      + "`workspace.extraFolders`: host folders mounted into this conversation's container beside the work folder at their identical absolute paths, read-write or read-only. "
      + "The value is `add <path> rw`, `add <path> ro` (read-write when no mode is given), `remove <path>`, or `none`. Each must be an existing directory inside the allowed root, outside the daemon's own trees "
      + "(runtime root, SSH and engine logins, container storage), and overlap neither the work folder nor another entry; another conversation's folder is allowed, and this conversation's members then see its files, instructions and memory. "
      + "Adding a folder or widening one to read-write posts an organization admin's approval card. It applies on the next message, which recreates the container; once mounted, a symlink in the work folder pointing at it resolves. "
      + "`workspace.driveFolder`: a Google Drive folder two-way-synced (rclone bisync) on a timer with the conversation's WHOLE work folder. Agent instructions and skills (CLAUDE.md, AGENTS.md, .claude/), "
      + "MEMORY.md and memory/, secrets (.env, keys), .git and dependency trees never cross, and a .driveignore file at the folder root adds exclusions. "
      + "Give a folder URL (https://drive.google.com/drive/folders/<id>), an ?id=<id> link or a bare folder id, or `off` to unlink it (already-synced files stay on both sides). "
      + "Linking needs an Enterprise license, Drive sync switched on with a service-account key in Settings, and the folder shared with that service account; the answer reports a read-only connection test. "
      + "It takes effect on the next sync (`sync_channel_drive` syncs now). "
      + "`vpn.enabled` (on/off; the conversation's managers): this conversation's already configured isolated VPN service, with its automatic startup. It does not configure profiles, change routes or grant container rights; "
      + "a starting VPN is NOT connected yet (read its status with `list_settings`); secrets and profiles are never returned. "
      + "The agent directory profile (the conversation's managers; never in a direct message), one call per field: `directory.description` (a short purpose for specialist recommendations), "
      + "`directory.examples` (example tasks, one per line) and `directory.hidden` (on/off: kept out of discovery); `none` clears a text. "
      + "It does not publish private channels to a wider audience or change skills or access. Announce the saved profile in your reply. "
      + "A conversation setting changes only the conversation this turn runs in: for another channel, tell the user to open /settings or send the request in that channel, or ask an admin. "
      + "It also changes ONE of the requester's OWN settings (`personal.*`, listed by `list_settings` under \"Your own settings\"): always the verified requester's, never another person's. "
      + "`personal.replyMentions` (on/off): automatic mentions at the end of their replies across channels — new users start off, existing users keep on until they opt out, and direct messages never add an automatic mention. "
      + "`personal.voiceAutoStart` (on/off, off by default): a voice clip they reply with in a thread where this agent answered last starts the agent without an @mention or reaction — "
      + "never for top-level messages, direct messages, a clip that mentions someone, or a thread where another agent spoke after this one; it works in every thread on chat systems that deliver unmentioned thread replies, and on some an administrator must turn that delivery on. "
      + composioKeyGuidance()
      + "Works only in a turn a person started. Say in your reply what was changed.",
    inputSchema: {
      key: z.string().min(1).max(80).describe("The setting's key, exactly as `list_settings` prints it (for example runtime.model, posture.network or personal.replyMentions)."),
      value: z.string().max(2000).describe("The new value: one of the choices `list_settings` prints, on or off for a switch, or `default` to remove this thread's own choice."),
    },
  }), async ({ key, value }) => {
    const scope = settingsToolScope(key);
    // A person's pasted Composio key is in the conversation's history whatever the answer (a
    // removal pastes nothing).
    const vouched = ctx.principalTrusted === true && Boolean(ctx.createdBy);
    const pasted = scope === "person" && key === PERSONAL_COMPOSIO_TOKEN && Boolean(String(value ?? "").trim());
    const after = pasted && vouched ? DELETE_THE_MESSAGE : "";
    if (!ctx.origin) return refused(NO_ORIGIN, after);
    if (scope === "person") {
      // One of the author's own settings: always their own record, whoever the text names. The
      // layer refuses anybody the gateway did not vouch for (an API run, another channel's agent),
      // a key anywhere but the person's own direct message, and never says a key back.
      const own = await service.changeSettings({ target: {}, scope: "person", changes: [{ key, value }] }, await personalToolDoor(ctx));
      if (!own.ok) return refused(vouched ? refusalText(own.refusal) : NO_VERIFIED_PERSON, after);
      if (key === PERSONAL_COMPOSIO_TOKEN) return ctx.text([pasted ? COMPOSIO_SAVED : COMPOSIO_REMOVED, ...own.notes].join(" ") + after);
      if (!own.changed.length) return ctx.text("Nothing changed: that is already your setting.");
      const asked = own.changed.length === 1 && own.changed[0].key === key && Object.hasOwn(PERSONAL_SAID, key) ? own.changed[0] : null;
      return ctx.text([asked ? PERSONAL_SAID[key](asked.to === true) : `Changed for you — ${own.changed.map((outcome) => outcome.said).join("; ")}.`, ...own.notes].join(" "));
    }
    if (scope === "channel") {
      // One of the conversation's own settings: always the capability's conversation.
      if (ctx.loadMeta && !(await ctx.loadMeta())) return ctx.text(NOT_SET_UP);
      const result = await service.changeSettings({ target: settingsToolConversation(ctx), scope: "channel", changes: [{ key, value }] }, conversationToolDoor(ctx));
      if (!result.ok) return refused(refusalText(result.refusal));
      // The VPN answers as its own tool did: what was requested, the control's words, and its status after.
      if (key === VPN_ENABLED) return ctx.text(await vpnSaid(value, result.changed.length > 0, result.notes));
      if (!result.changed.length) return ctx.text("Nothing changed: this conversation already has that.");
      const asked = result.changed.find((outcome) => outcome.key === key);
      const along = result.changed.filter((outcome) => outcome !== asked);
      return ctx.text([`✅ ${asked ? await conversationSaid(asked, ctx) : `Changed for this conversation — ${along.map((outcome) => outcome.said).join("; ")}.`}`,
        ...(asked && along.length ? [`Also changed with it — ${along.map((outcome) => outcome.said).join("; ")}.`] : []), ...result.notes].join(" "));
    }
    const result = await service.changeSettings({ target: settingsToolTarget(ctx), scope: "thread", changes: [{ key, value }] }, settingsToolDoor(ctx));
    if (!result.ok) return refused(refusalText(result.refusal));
    if (!result.changed.length) return ctx.text("Nothing changed: this thread already uses that.");
    const pinned = result.changed.some((outcome) => outcome.key === RUNTIME_HARNESS && Boolean(outcome.to));
    // A reset that leaves the thread on the harness its session started on: that is the headline,
    // marked as what the person is told, and nothing after it says the change applies next message.
    const stays = result.notes.filter(isSessionStaysNote);
    if (stays.length) {
      return ctx.text([`Tell the person this first: ${stays.join(" ")}`, `Stored for this thread — ${result.changed.map((outcome) => outcome.said).join("; ")}.`,
        ...result.notes.filter((note) => !isSessionStaysNote(note))].join(" "));
    }
    return ctx.text([`Changed for this thread — ${result.changed.map((outcome) => outcome.said).join("; ")}.`, ...result.notes, ...(result.working ? [] : [NEXT_MESSAGE]), ...(pinned ? [PINNED] : [])].join(" "));
  });
}
