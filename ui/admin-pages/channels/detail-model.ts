// Admin → Conversations, the open conversation's editors: what they read, send and say, as pure
// functions (no DOM). Ported from the legacy editors in public/app.js and the client-state helpers
// they used (public/admin-state.js, public/admin-conversation-templates.js), so the release and
// the shell agree on every request body.
import type { Api } from "../../kit/api.ts";
import { type ConversationMeta, profileOf } from "./model.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(value, key);

// ── Conversation templates ─────────────────────────────────────────────────────────────────────
export interface ConversationTemplate { id: string; title: string; description: string }
export const CONVERSATION_TEMPLATES: readonly ConversationTemplate[] = [
  { id: "channel", title: "New channel template", description: "Copied when the bot first joins a channel. Changes apply to future channels." },
  { id: "user", title: "User DM template", description: "Default for member DMs. Changes apply to DMs following this template." },
  { id: "admin", title: "Admin DM template", description: "Default for admin DMs. Changes apply to DMs following this template." },
];

export interface SettingsAnswer {
  settingsVersion?: string | number;
  channelTemplate?: Record<string, unknown>;
  dmTemplates?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export function templateConfig(settings: SettingsAnswer | null | undefined, id: string): Record<string, unknown> {
  const config = id === "channel" ? settings?.channelTemplate : settings?.dmTemplates?.[id];
  return isRecord(config) ? config : {};
}

// ── Settings: send the change, not the form (public/admin-state.js) ────────────────────────────
export function settingValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === "object" || typeof b === "object") {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  return false;
}

export function diffSettingsPayload(baseline: Record<string, unknown> = {}, next: Record<string, unknown> = {}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next || {})) {
    if (value === undefined) continue;
    if (own(baseline || {}, key) && settingValuesEqual(baseline[key], value)) continue;
    patch[key] = value;
  }
  return patch;
}

export function changedSettingKeys(before: Record<string, unknown> = {}, after: Record<string, unknown> = {}): string[] {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter(key => !settingValuesEqual(before?.[key], after?.[key])).sort();
}

// Editors may omit unavailable catalog entries: keep the stored representation of every untouched
// field, and retry an unrelated settings write once against the version the server returned.
export async function saveConversationTemplate({ api, id, stored, version, baseline, values }: {
  api: Api; id: string; stored: Record<string, unknown>; version: unknown; baseline: Record<string, unknown>; values: Record<string, unknown>;
}): Promise<{ previousVersion: unknown; settings: SettingsAnswer }> {
  const config = { ...stored, ...diffSettingsPayload(baseline, values) };
  const patch = id === "channel" ? { channelTemplate: config } : { dmTemplates: { [id]: config } };
  const write = (settingsVersion: unknown) => api.put<SettingsAnswer>("/api/settings", { ...patch, settingsVersion, connectSlack: false });
  try {
    return { previousVersion: version, settings: await write(version) };
  } catch (error) {
    const refusal = error as { status?: number; body?: SettingsAnswer };
    if (refusal?.status !== 409 || !refusal.body?.settingsVersion) throw error;
    if (changedSettingKeys(stored, templateConfig(refusal.body, id)).length) {
      throw new Error("This template changed elsewhere. Discard your draft to load the latest version.");
    }
    return { previousVersion: refusal.body.settingsVersion, settings: await write(refusal.body.settingsVersion) };
  }
}

// ── A saved channel record (public/admin-state.js reconcileChannelMeta) ────────────────────────
// The server's answer is the validated, committed record. A token it echoes becomes has*/last4.
export function reconcileChannelMeta(current: ConversationMeta = {}, saved: Record<string, unknown> = {}): ConversationMeta {
  const next: ConversationMeta = { ...current, ...saved };
  if (own(saved, "composioToken")) {
    const token = String(saved.composioToken || "");
    next.hasComposioToken = Boolean(token);
    next.composioTokenLast4 = token ? token.slice(-4) : "";
  }
  if (own(saved, "makeToolboxKey")) {
    const key = String(saved.makeToolboxKey || "");
    next.hasMakeToolboxKey = Boolean(key);
    next.makeToolboxKeyLast4 = key ? key.slice(-4) : "";
  }
  return next;
}

// ── Named members (the conversation's live roster) ─────────────────────────────────────────────
export interface RosterMember { id: string | number; name?: string; admin?: boolean; approved?: boolean; selectable?: boolean; note?: string; isExternal?: boolean }
export interface CheckItem { value: string; label: string; locked?: boolean; inherited?: boolean; badge?: string; reason?: string; note?: string }

// One checklist row per roster member. A row the chat system cannot name is disabled with its
// reason; someone who is not an approved user cannot be newly ticked, and one already listed stays
// editable so the list can be cleared of them.
export function channelGuestItems(members: readonly RosterMember[], listedIds: readonly unknown[] = []): CheckItem[] {
  const listed = new Set((listedIds || []).map(String));
  return members.map(member => {
    const selectable = member.selectable !== false;
    const user = Boolean(member.admin || member.approved);
    const isListed = listed.has(String(member.id));
    const flags = !selectable
      ? ` · ${member.note || "cannot be named here"}`
      : `${member.admin ? " · admin" : member.approved ? " · approved"
        : isListed ? " · listed, not admitted until an admin approves them as a user (untick to remove)"
          : " · not an approved user (an admin approves users first)"}${member.isExternal ? " · external" : ""}`;
    return { value: String(member.id), label: `${member.name || member.id} (${member.id})${flags}`, locked: !selectable || (!user && !isListed) };
  });
}

export interface Roster { items: CheckItem[]; members: RosterMember[]; notes: string[] }

// GET /api/channels/:id/members as checklist rows against the saved named members. Never the
// organization's user list.
export async function loadChannelGuestRoster(api: Api, channelId: string, listedIds: readonly unknown[] = []): Promise<Roster> {
  const result = await api.get<Record<string, unknown>>(`/api/channels/${encodeURIComponent(channelId)}/members`);
  const label = typeof result?.platformLabel === "string" && result.platformLabel ? result.platformLabel : "The chat system";
  if (!Array.isArray(result?.members)) throw new Error(`${label} did not return a valid member roster.`);
  const members = (result.members as unknown[]).filter(isRecord) as unknown as RosterMember[];
  const notes = Array.isArray(result.notes) ? result.notes.map(String).filter(Boolean) : [];
  return { items: channelGuestItems(members, listedIds), members, notes };
}

export function channelGuestLoadingText(platformLabel: string): string {
  return `Loading current ${platformLabel || "conversation"} members…`;
}

// Only an explicit edit of a loaded list replaces it: an unrelated save never revokes anyone.
export function channelGuestSavePatch(ready: boolean, selectedIds: readonly string[], changed = false): { allowedUsers?: string[] } {
  if (!ready || !changed) return {};
  return { allowedUsers: [...new Set((selectedIds || []).map(String))] };
}

export function channelGuestAcceptedIds(ready: boolean, allowedUsers: unknown): string[] | null {
  if (!ready) return null;
  return [...new Set((Array.isArray(allowedUsers) ? allowedUsers : []).map(String))];
}

// ── Selected connections (src/config/connection-list.ts) ───────────────────────────────────────
export type McpList = "connections" | "codex-channel";
export const MCP_LIST_IDS: readonly McpList[] = ["connections", "codex-channel"];
export type McpEntry = Record<string, unknown>;

// The key of one entry of the one list of selected connections: an app family by its id, a server
// by its name, whichever harness catalog it was chosen from. A catalog row carries its key.
export function connectionEntryKey(entry: unknown): string {
  if (!isRecord(entry)) return typeof entry === "string" && entry ? `string:${entry}` : "";
  if (typeof entry.key === "string" && entry.key) return entry.key;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (entry.kind === "tool-group" && text(entry.id) && text(entry.serverName) && text(entry.toolPrefix)) return `app:${entry.id}`;
  const runtimeServer = entry.kind === "server" && text(entry.id) && text(entry.serverName) ? text(entry.serverName) : "";
  const name = runtimeServer || text(entry.name) || text(entry.serverName) || text(entry.id);
  return name ? `server:${name}` : "";
}

export const mcpEntryId = (entry: unknown) => (isRecord(entry) ? String(entry.id || entry.name || "") : "");
export const mcpKeyFor = (list: McpList, entry: unknown) => (list === "connections" ? connectionEntryKey(entry) : mcpEntryId(entry));

// While a list's catalog loads, keep the authoritative selection; once loaded, adopt what is ticked.
export function captureGrantMcpSelection(current: Partial<Record<McpList, readonly string[]>>, list: McpList, visible: readonly string[], loading = false): Record<McpList, string[]> {
  const state = Object.fromEntries(MCP_LIST_IDS.map(id => [id, Array.isArray(current[id]) ? [...new Set(current[id]!.map(String))] : []])) as Record<McpList, string[]>;
  if (loading || !MCP_LIST_IDS.includes(list)) return state;
  state[list] = [...new Set((visible || []).map(String))];
  return state;
}

// ── Skill grants of a template or a custom direct message ──────────────────────────────────────
export interface PersonalSkill { slug: string; createdBy?: string }
export interface SkillOption { value: string; label: string; enabled?: boolean; foreign?: boolean }

// A granted skill absent from discovery stays listed and checked (an unrelated save never revokes
// it); another person's personal skill is listed unchecked and removed on the next save.
export function accessGrantSkillOptions(available: readonly string[] = [], saved: readonly unknown[] = [], { personal = [], ownerId = "" }: { personal?: readonly PersonalSkill[]; ownerId?: string } = {}): SkillOption[] {
  const clean = (values: readonly unknown[]) => [...new Set((values || []).filter((name): name is string => typeof name === "string").map(name => name.trim()).filter(Boolean))];
  const owners = new Map((personal || []).filter(skill => skill && typeof skill.slug === "string").map(skill => [skill.slug.toLowerCase(), String(skill.createdBy || "")]));
  const isForeign = (name: string) => owners.has(name.toLowerCase()) && (!ownerId || owners.get(name.toLowerCase()) !== ownerId);
  const mine = ownerId ? (personal || []).filter(skill => skill && skill.createdBy === ownerId).map(skill => skill.slug) : [];
  const availableNames = clean([...(available || []), ...mine]).filter(name => !isForeign(name));
  const savedNames = clean(saved);
  const known = new Set(availableNames);
  const enabled = new Set(savedNames);
  const mineKeys = new Set(mine.map(name => name.toLowerCase()));
  return [
    ...availableNames
      .map(name => ({ value: name, label: mineKeys.has(name.toLowerCase()) ? `${name} · personal` : name, enabled: enabled.has(name) }))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.label.localeCompare(b.label)),
    ...savedNames.filter(name => !known.has(name)).map(name => isForeign(name)
      ? { value: name, label: `${name} · ${ownerId ? "another person's" : "a"} personal skill — not loaded; removed on save`, foreign: true }
      : { value: name, label: `${name} · unavailable` }),
  ];
}

export function accessGrantSkillSelection(options: readonly SkillOption[] = [], saved: readonly unknown[] = []): string[] {
  const foreign = new Set(options.filter(option => option.foreign).map(option => option.value));
  return (saved || []).filter((name): name is string => typeof name === "string" && !foreign.has(name.trim()));
}

// ── Mode ───────────────────────────────────────────────────────────────────────────────────────
export type Profile = "read" | "worker" | "admin";
export const isProfile = (value: string): value is Profile => value === "read" || value === "worker" || value === "admin";

// What each mode stores, for the editor's live preview only: a save sends the mode by name
// (`profile`) and the server writes the flags.
export const MODE_PREVIEW_FLAGS: Readonly<Record<Profile, { adminMode: boolean; allowBash: boolean }>> = {
  read: { adminMode: false, allowBash: false },
  worker: { adminMode: false, allowBash: true },
  admin: { adminMode: true, allowBash: true },
};

export const PROFILE_HELP: Readonly<Record<Profile, string>> = {
  read: "Reads files. Edits and commands need approval. Selecting Read-only turns Auto off.",
  worker: "Runs commands and edits files in this channel’s folder only. Auto approves tool requests automatically; Clean removes optional skills and connectors.",
  admin: "Admins get all tools without approval prompts. Other members get Worker with the selected Auto and Clean options. Confined to the channel folder unless “Admin channels can access the host home” is enabled in Settings → Container runtime. That setting adds the home mount only to trusted admin runs in Admin channels; other members retain their project mounts. It does not grant host root access.",
};

export const ACCESS_HELP: Readonly<Record<string, string>> = {
  approved: "Anyone on the org's approved list who is a member of this channel can talk to the bot here. (Default.)",
  admins: "Only gateway admins can talk to the bot in this channel, plus the approved users ticked under Named members below.",
  none: "Locked — nobody can use the bot here, admins included, until you tick them under Named members below. Only admins and approved users can be named. Switching from Approved members clears the approved users from that list, so save the switch first and then tick who stays.",
};

// A stored access policy the editor shows: the retired "everyone" reads as "approved".
export const accessPolicy = (value: unknown) => (value === "admins" || value === "none" ? value : "approved");
export const managementPolicy = (value: unknown) => (value === "admins" || value === "members" || value === "custom" ? value : "admins");

// The editor's values with the two mode flags replaced by the mode they pick.
export function modeByName({ adminMode, allowBash, ...values }: Record<string, unknown>): Record<string, unknown> {
  return { ...values, profile: profileOf({ adminMode: Boolean(adminMode), allowBash: Boolean(allowBash), autoMode: Boolean(values.autoMode) }) };
}

// A body without the fields a linked folder setup owns (they follow the source conversation).
export function withoutLinkedFields(body: Record<string, unknown>, linkedFields: unknown): Record<string, unknown> {
  const fields = Array.isArray(linkedFields) ? linkedFields.map(String) : [];
  return Object.fromEntries(Object.entries(body).filter(([key]) => !fields.includes(key === "licensePool" ? "engine" : key)));
}

// ── Budget ─────────────────────────────────────────────────────────────────────────────────────
export interface Budget { month: string; spentUSD: number; limitUSD: number | null; allowed?: boolean; unpricedRuns?: number }

export function budgetText(budget: Budget): string {
  const limit = budget.limitUSD === null ? " · Unlimited" : ` of $${budget.limitUSD.toFixed(2)}${!budget.allowed ? " · New agent runs paused" : ""}`;
  const unpriced = budget.unpricedRuns ? ` · ${budget.unpricedRuns} unpriced run(s)${budget.limitUSD === null ? "" : "; repair pricing to resume"}` : "";
  return `${budget.month} UTC: $${budget.spentUSD.toFixed(2)} recorded${limit}${unpriced}`;
}

// ── Drive sync ─────────────────────────────────────────────────────────────────────────────────
export interface DriveSyncLast { at: string | number; ok: boolean; firstRun?: boolean; summary?: string }

export function describeDriveSyncResult(last: DriveSyncLast | null | undefined): string {
  if (!last) return "";
  const when = new Date(last.at).toLocaleTimeString();
  return last.ok ? `✓ Synced at ${when}${last.firstRun ? " (first full resync)" : ""}.` : `✗ Sync failed at ${when}: ${last.summary || "unknown error"}`;
}

// ── VPN ────────────────────────────────────────────────────────────────────────────────────────
export interface VpnSnapshot { state?: string; message?: string; configured?: boolean; enabled?: boolean; running?: boolean; busy?: boolean; allowNetwork?: boolean; missingSecrets?: string[] }
const VPN_LABELS: Readonly<Record<string, string>> = { unconfigured: "Not configured", unavailable: "Unavailable", off: "Off", starting: "Starting", on: "Connected", stopping: "Stopping", failed: "Failed" };

// The state word, plus the server's message only where the word cannot say why on its own.
export function vpnStatusText(snapshot: VpnSnapshot): string {
  const explained = ["failed", "unavailable"].includes(snapshot.state ?? "") ? snapshot.message : "";
  const parts = [(snapshot.state && VPN_LABELS[snapshot.state]) || "Unknown", explained];
  if (!snapshot.configured) parts.push("An administrator must import the VPN profile and prepare the channel’s VPN service first.");
  if (snapshot.missingSecrets?.length) parts.push(`Add in Environment: ${snapshot.missingSecrets.join(", ")}.`);
  if (snapshot.configured && !snapshot.allowNetwork) parts.push("Enable Network and save the channel before starting VPN.");
  return parts.filter(Boolean).join(" · ");
}

// ── Skill templates (Skills → Templates) ───────────────────────────────────────────────────────
export interface SkillTemplate { slug: string; name: string; resolved?: string[] }

export function readSkillTemplates(value: unknown): SkillTemplate[] {
  const list = isRecord(value) && Array.isArray(value.templates) ? value.templates : [];
  return list.filter(isRecord).filter(t => typeof t.slug === "string").map(t => ({
    slug: String(t.slug), name: typeof t.name === "string" ? t.name : String(t.slug),
    resolved: Array.isArray(t.resolved) ? t.resolved.map(String) : [],
  }));
}
