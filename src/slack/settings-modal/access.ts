// Who the Slack Settings modal answers to, and its Access page. Every interaction re-admits the
// clicker (channelSettingsContext); every write goes through the settings layer's door for this
// page (settingsRuntimeDoor), which asks the handler's own admission again right before it stores.
// The Access page's people and its save live here too. Moved out of src/slack/app.js
// (bf-app-settings-helpers), which still exports every name it exported before.
import { getChannelMeta, getUsers, isAdmin } from "../../config/store.js";
import { namedMembersNote } from "../../config/named-members.ts";
import { ensureChannelFolder } from "../../gateway/folders.js";
import { effectiveMeta } from "../../gateway/run.js";
import { ACCESS_MANAGER_REFUSAL, namedMembersChange } from "../../gateway/settings/access.ts";
import { authorityRefusal } from "../../gateway/settings/authority.ts";
import { POSTURE_MODE } from "../../gateway/settings/posture.ts";
import { changeSettings } from "../../gateway/settings/service.ts";
import { accessFormChanges, accessSettingsPatch, assertAccessManager, memberCanUse } from "../access-settings.js";
import { buildChannelSettingsErrorView } from "../channel-settings.js";
import { fileExplorerContext } from "../handlers/file-explorer.ts";
import { filterConversationHumanMemberIds, withChannelMembershipLock } from "../members.js";
import { slackRuntimeDoor } from "../runtime-door.ts";

// Slack payloads, channel records and the Block Kit the JavaScript view builders return are
// untyped JavaScript objects; the modules of this folder pass them through as they are.
export type Loose = Record<string, any>;
export type SlackClient = any;
/** The admitted conversation a Settings interaction acts on. */
export interface SettingsEntry extends Loose { slug: string; name?: string; channelId?: string }
/** The modal's private metadata: the conversation, the thread it was opened from and its owner. */
export interface SettingsState extends Loose { channelId: string; slug: string; ownerId: string; threadTs?: string; tab?: string }
/** A Bolt action or view submission, as the handlers read it. */
export interface SlackHandlerArgs { ack: (response?: Loose) => Promise<unknown>; body: Loose; action?: Loose; view?: Loose; client: SlackClient }
/** The handler's own check of the clicker, which the settings layer asks again before it stores. */
export type Admission = () => Promise<void>;

// ── Settings for authorized channel users ──────────────────────────────────
// Re-check access and membership on every interaction; Cloud MCP additionally requires admin.
export const SETTINGS_PURPOSE = {
  expired: "This channel settings view expired. Open it again from a recent reply.",
  denied: "You're not authorized to view this channel's settings.",
};

export async function channelSettingsContext(client: unknown, { channelId, userId, expectedSlug = "", verifyMembership = false, cloudMcp = false, accessSettings = false }: {
  channelId: string; userId: string; expectedSlug?: string; verifyMembership?: boolean; cloudMcp?: boolean; accessSettings?: boolean;
}) {
  const ctx = await fileExplorerContext(client, {
    channelId,
    userId,
    expectedSlug,
    verifyMembership,
    purpose: SETTINGS_PURPOSE,
  });
  if (accessSettings) assertAccessManager(ctx.meta, {
    authorId: userId, isAdminUser: ctx.userIsAdmin, isApprovedUser: ctx.userIsApproved,
  });
  if (cloudMcp && !ctx.userIsAdmin) throw new Error("Only administrators can manage Cloud MCP.");
  return ctx as typeof ctx & { entry: SettingsEntry; meta: Loose };
}

// The bot's Web API client, for the reads a page build makes outside a click (the Access page's
// one membership read, the Composio list's last authority check). Set by src/slack/app.js
// startSlack; null until Slack connects, and in tests.
let settingsClient: SlackClient = null;
export function setSettingsClient(client: SlackClient) {
  settingsClient = client;
}
export function settingsSlackClient(): SlackClient {
  return settingsClient;
}

// The Access page's people: everyone with a setting of their own in this channel — a named
// member, an exclusion, a named manager — read from the channel record and the user store alone,
// so drawing the page costs no Slack API call whatever the channel's size. `focusId` (the person a
// search picked) adds that one row, with whether they are in the channel (one membership read).
export async function accessPeople(meta: Loose, channelId: string, focusId = "") {
  if (meta.isDM) return { people: [], focus: null };
  const users: Loose = await getUsers();
  const guests = new Set<string>(meta.allowedUsers || []);
  const excluded = new Set<string>(meta.excludedUsers || []);
  const managers = new Set<string>(meta.managers || []);
  const row = (id: string) => {
    const record = users[id] || {};
    const who = { isAdminUser: Boolean(record.isAdmin), isApprovedUser: Boolean(record.approved) };
    return {
      id, name: record.name || id,
      isAdmin: who.isAdminUser, approved: who.isApprovedUser,
      guest: guests.has(id), excluded: excluded.has(id) && !who.isAdminUser,
      use: memberCanUse(meta, id, who), manage: managers.has(id),
    };
  };
  const people = [...new Set([...guests, ...excluded, ...managers])].map(row)
    .sort((a, b) => Number(b.excluded) - Number(a.excluded) || Number(b.guest) - Number(a.guest) || a.name.localeCompare(b.name));
  let focus = null;
  if (focusId) {
    let inChannel = null;
    if (settingsClient) {
      try { inChannel = (await filterConversationHumanMemberIds(settingsClient, channelId, [focusId])).includes(focusId); } catch { inChannel = null; }
    }
    focus = { ...row(focusId), inChannel };
  }
  return { people, focus };
}

// The Settings page's runtime controls are a door of the settings layer (runtime-door.ts). The
// page works out what a control stores, as it always did, and hands that over as resolved; the
// layer checks who is asking — the handler's own check of the clicker (`admission`), made again
// right before the write — stores it and writes its audit row.
export const settingsRuntimeDoor = (actorId: string, admission: Admission) => slackRuntimeDoor("settings", { actor: actorId, admission });
// A Settings write names who admitted the clicker: the conversation's default and the thread
// reset have no caller but the handler, so they refuse to run without its check.
export function requireAdmission(admission: unknown, what: string) {
  if (typeof admission !== "function") throw new TypeError(`${what} needs the caller's own admission of the acting person.`);
  return admission as Admission;
}
/**
 * The admission a Settings click hands the layer, for a handler that has just made `recheck`
 * itself for this very click. The layer asks twice — when it starts on a change and again right
 * before it stores — and the first of those is the handler's own check moments ago, so only what
 * follows it lists the conversation's members again: a click costs one more listing, not two,
 * and the check at the write is always made.
 */
export function settingsClickAdmission(recheck: () => Promise<unknown>): Admission {
  let justChecked = true;
  return async () => {
    if (justChecked) { justChecked = false; return; }
    await recheck();
  };
}
// applyThreadRuntimeSelection predates the door and is also called directly, with no Slack
// client to ask, by callers that vouch for the actor themselves (the handler below never does:
// it always hands its check over).
export const admittedByCaller: Admission = async () => {};
export const EXPIRED_SETTINGS_VIEW = "This channel settings view expired. Open it again from a recent reply.";

// The access form was a pushed modal until its controls moved onto General Settings itself. One
// left open across that deploy still submits here: answer it with where the controls went rather
// than saving a form nothing builds any more, or leaving the submit unhandled.
export async function handleAccessSettingsSubmission({ ack }: Pick<SlackHandlerArgs, "ack">) {
  await ack({ response_action: "update", view: buildChannelSettingsErrorView(
    "Channel access settings now live on the Settings page itself. Reopen ⚙️ Settings → General Settings to change them — each control there saves on its own.",
  ) });
}

/**
 * A settings-layer refusal of an access save, in the page's words. A manager's rule refused in a
 * shared conversation (the layer's manager words, whatever the setting's own rule) is the page's
 * manager sentence; a direct message keeps the layer's own words about its owner.
 */
export function accessSaveRefusal(refusal: { code: string; key?: string; needs?: string; text: string }): string {
  if (refusal.code !== "authority") return refusal.text;
  if (refusal.needs === "manager" || refusal.needs === "owner-or-manager" || refusal.text === authorityRefusal("manager")) return ACCESS_MANAGER_REFUSAL;
  return refusal.key === POSTURE_MODE && refusal.needs === "admin" ? "Only administrators can enable Admin mode." : refusal.text;
}

// Serialize with member-left cleanup, verify selected humans, then re-read authorization and
// policy at the write boundary. Never accept arbitrary fields from a Slack submission.
export async function saveAccessSettings(client: SlackClient, state: SettingsState, userId: string, submitted: Loose | ((current: Loose) => Loose)) {
  if (state.ownerId !== userId) throw new Error("This access editor isn't yours.");
  return withChannelMembershipLock(state.channelId, async () => {
    const args = { channelId: state.channelId, userId, expectedSlug: state.slug, verifyMembership: true, accessSettings: true };
    const first = await channelSettingsContext(client, args);
    const form = typeof submitted === "function" ? submitted(first.meta) : submitted;
    // The early answer, in the page's words: Slack's own id shape and the definitions' rules.
    accessSettingsPatch(first.meta, form, { authorId: userId, isAdminUser: first.userIsAdmin, isApprovedUser: first.userIsApproved });
    const { entry, meta: before } = first;
    // The write is the settings layer's (src/gateway/settings/): the one mode function, the
    // definitions' rules judged again on the record being replaced, every named person checked
    // against the channel's current human members (read here, inside the membership lock), and
    // the shared audited write that narrows the named members when the policy is tightened.
    const door = {
      ...slackRuntimeDoor("settings", { actor: userId, admission: async () => { await channelSettingsContext(client, args); } }),
      members: (ids: string[]) => filterConversationHumanMemberIds(client, state.channelId, ids),
    };
    const result = await changeSettings({ target: { channelId: state.channelId, slug: entry.slug }, scope: "channel", changes: accessFormChanges(form) }, door);
    if (!result.ok) {
      const { refusal } = result;
      throw new Error(accessSaveRefusal(refusal));
    }
    const saved = await getChannelMeta(entry.slug);
    if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
    await ensureChannelFolder(entry.slug, effectiveMeta(saved));
    const { evicted, actorNamed } = namedMembersChange(before, saved, [...new Set<string>(form.allowedUsers)], userId);
    return { entry, saved, userIsAdmin: await isAdmin(userId), dropped: evicted, actorNamed, note: namedMembersNote({ evicted, actorNamed, settings: saved }) };
  });
}
