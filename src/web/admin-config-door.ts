// The admin dashboard's door to the settings layer (src/gateway/settings/) for where a
// conversation's agent works and how the agent directory describes it: the `workDir`,
// `extraFolders`, `syncDriveFolder` and `agentDirectory` keys of the conversation editor's save
// (PUT /channels/:channelId/meta in routes/channels.js), and the conversation's VPN switch
// (PUT /channels/:channelId/vpn).
//
// Who is acting is the signed-in admin session, as for the runtime and posture keys
// (./admin-runtime-door.ts adminDoor). The save stays ONE audited write of the whole form, so this
// door prepares its keys as one settings change and the route folds the result into its own write
// (AdminConfigSave.channelPatch), as it folds the posture door's.
//
// What the layer decides here, as on every other door:
//   - a work folder and the additional folders pass the containment checks every door shares
//     (workspace.ts parseWorkDir, parseExtraFolders), the folders against the work folder THIS
//     save ends up with: the two are prepared in one request, and the layer reads the work folder
//     a request names beside them;
//   - a Drive folder is a link a folder id can be read from, and linking one needs the Enterprise
//     entitlement (withheld whoever asks: 403); unlinking never does;
//   - the agent directory profile is the directory writer's, merged into the stored profile;
//   - the VPN switch is the external VPN writer's: the one control, with its lock and its checks.
// What stays this door's own, as it was before the layer:
//   - the form sends every field on every save, so only a value that CHANGED is a change: a stored
//     work folder or folder list is never checked again by an unrelated save (a grandfathered
//     value stays until somebody changes it); a trimmed equal work folder or Drive link, or the
//     same list in normalized form (extra-folders.js normalizeExtraFolders), is no change;
//   - a direct message has no directory profile: the key is ignored there, as before.
import { ADMIN_UI_ACTOR } from "../config/channel-audit.js";
import type { ChannelSettings } from "../config/channel-settings.ts";
import { sanitizeAgentDirectoryProfile } from "../gateway/agent-directory.js";
import { normalizeExtraFolders } from "../gateway/extra-folders.js";
import { DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN } from "../gateway/settings/directory.ts";
import { createSettingsRegistry } from "../gateway/settings/registry.ts";
import { createSettingsService, prepareSettingsChange } from "../gateway/settings/service.ts";
import type { SettingChange, SettingRefusal } from "../gateway/settings/types.ts";
import { VPN_ENABLED, createVpnSetting, type VpnControl, type VpnStatus } from "../gateway/settings/vpn.ts";
import { WORKSPACE_DRIVE_FOLDER, WORKSPACE_EXTRA_FOLDERS, WORKSPACE_WORK_DIR } from "../gateway/settings/workspace.ts";
import { adminDoor } from "./admin-runtime-door.ts";

type Meta = ChannelSettings;
type Body = Record<string, unknown>;
type Folder = { path: string; mode: "rw" | "ro" };
type Profile = { description: string; examples: string[]; hidden: boolean };
const folders = normalizeExtraFolders as (value: unknown) => Folder[];
const profileOf = sanitizeAgentDirectoryProfile as (value: unknown) => Profile;
const trimmed = (value: unknown): string => String(value ?? "").trim();
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isDirectMessage = (meta: Meta | null | undefined): boolean => Boolean(meta && (meta.isDM === true || meta.type === "im"));
/** A folder list as the layer takes it: one `rw <path>` or `ro <path>` per line. */
const foldersText = (list: readonly Folder[]): string => list.map((entry) => `${entry.mode} ${entry.path}`).join("\n");

/** The profile keys of one save that differ from the stored profile. */
function profileChanges(sent: Record<string, unknown>, stored: Profile): SettingChange[] {
  const changes: SettingChange[] = [];
  if (Object.hasOwn(sent, "description")) {
    const value = sent.description;
    // Text is compared as the profile stores it; anything else is the layer's to refuse.
    if (typeof value !== "string" || profileOf({ description: value }).description !== stored.description) changes.push({ key: DIRECTORY_DESCRIPTION, value });
  }
  if (Object.hasOwn(sent, "examples")) {
    const value = sent.examples;
    const same = Array.isArray(value) && value.every((entry) => typeof entry === "string")
      && JSON.stringify(profileOf({ examples: value }).examples) === JSON.stringify(stored.examples);
    if (!same) changes.push({ key: DIRECTORY_EXAMPLES, value });
  }
  if (Object.hasOwn(sent, "hidden") && sent.hidden !== stored.hidden) changes.push({ key: DIRECTORY_HIDDEN, value: sent.hidden });
  return changes;
}

/** The workspace and directory keys of one save that change what is stored, as the layer's settings. */
export function adminConfigChanges(body: Body, record: Meta | null | undefined): SettingChange[] {
  const own = record || {};
  const changes: SettingChange[] = [];
  // The value as typed: the layer tries it trimmed, then as typed (a folder whose name ends in a space).
  if (typeof body.workDir === "string" && trimmed(body.workDir) !== trimmed(own.workDir)) changes.push({ key: WORKSPACE_WORK_DIR, value: body.workDir });
  if (Array.isArray(body.extraFolders)) {
    const wanted = folders(body.extraFolders);
    if (JSON.stringify(wanted) !== JSON.stringify(folders(own.extraFolders))) changes.push({ key: WORKSPACE_EXTRA_FOLDERS, value: foldersText(wanted) });
  }
  if (typeof body.syncDriveFolder === "string" && trimmed(body.syncDriveFolder) !== trimmed(own.syncDriveFolder)) changes.push({ key: WORKSPACE_DRIVE_FOLDER, value: body.syncDriveFolder });
  if (isRecord(body.agentDirectory) && !isDirectMessage(record)) changes.push(...profileChanges(body.agentDirectory, profileOf(own.agentDirectory)));
  return changes;
}

export interface AdminConfigSave {
  /**
   * The keys to write over `record` — the record this save replaces, with the save's other changes
   * already on it — or null when they move nothing. Synchronous, for the store's write transaction.
   */
  channelPatch(record: ChannelSettings): Partial<ChannelSettings> | null;
  /**
   * After the route's audited write: the writers' declared effects (the agent directory's own audit
   * row). Never throws: the save is stored whatever an effect does.
   */
  settled(after: ChannelSettings): Promise<void>;
}

/**
 * The workspace and directory keys of one conversation-editor save, prepared: null when the save
 * changes none, a refusal when the layer refuses them (answered by the route: 400 for a value it
 * cannot take, 403 for a Drive link without Enterprise or the admin session's own standing).
 * `meta`: the conversation's record as stored (null when it has none yet).
 */
export async function prepareAdminConfigSave(input: { body: Body; channelId: string; slug: string; meta: ChannelSettings | null; actor?: string; request?: { headers?: unknown } }): Promise<AdminConfigSave | { refusal: SettingRefusal } | null> {
  const changes = adminConfigChanges(input.body, input.meta);
  if (!changes.length) return null;
  // ONE request: the folders are validated against the work folder the same save names.
  const prepared = await prepareSettingsChange({ target: { channelId: input.channelId, slug: input.slug, meta: input.meta }, scope: "channel", changes }, adminDoor(input.actor, input.request));
  if ("refusal" in prepared) return prepared;
  return {
    channelPatch: (record) => prepared.channelPatch(record),
    async settled(after) {
      try { await prepared.settled(after); } catch (error) { console.warn(`[admin] a conversation save's side effect failed: ${error instanceof Error ? error.message : String(error)}`); }
    },
  };
}

// ── The VPN switch ────────────────────────────────────────────────────────────────────────────
/**
 * The status a refused VPN change answers, as the control answered it before the layer: 400 for
 * a value it cannot take, 403 for the session's standing, 409 for what the deployment or the
 * service's state refuses (Network off, missing secrets, not configured, changing state), 503 when
 * the service could not be controlled.
 */
export function vpnRefusalStatus(refusal: SettingRefusal): number {
  const statuses: Partial<Record<SettingRefusal["code"], number>> = { invalid: 400, authority: 403, door: 403, withheld: 409, "not-applicable": 409, unavailable: 503 };
  return statuses[refusal.code] ?? 400;
}

/**
 * Turn one conversation's VPN on or off through the layer, on behalf of the signed-in admin
 * session: the status the control answered after the change (or, for a change that moved nothing,
 * the status as it is), or the refusal. `source` is the label the control's audit events carry.
 * `control`: the VPN control (injectable, as the route's own is).
 */
export async function changeAdminVpn(input: { channelId: string; slug: string; enabled: boolean; control: VpnControl; source: string; actor?: string; request?: { headers?: unknown } }): Promise<{ status: VpnStatus } | { refusal: SettingRefusal }> {
  // What the control answered after acting: the route's answer, in the control's own shape.
  let answered: VpnStatus | null = null;
  const control: VpnControl = {
    getStatus: (channelId) => input.control.getStatus(channelId),
    setEnabled: async (channelId, enabled, options) => (answered = await input.control.setEnabled(channelId, enabled, options)),
  };
  const vpn = createVpnSetting(control);
  const service = createSettingsService(createSettingsRegistry(vpn.settings), { writers: { vpn: vpn.writer } });
  const base = adminDoor(input.actor, input.request);
  // The control's audit names the console when the session names no account.
  const door = { ...base, source: input.source, actor: { ...base.actor, accountId: base.actor.accountId || ADMIN_UI_ACTOR } };
  const result = await service.changeSettings({ target: { channelId: input.channelId, slug: input.slug }, scope: "channel", changes: [{ key: VPN_ENABLED, value: input.enabled }] }, door);
  if (!result.ok) return { refusal: result.refusal };
  return { status: answered ?? await input.control.getStatus(input.channelId) };
}
