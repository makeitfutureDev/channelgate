// The Activity dashboard's Skills page: which conversations a viewer may configure (the same rule
// as the Automations page — accessContext().allows, and only the viewer's OWN direct messages),
// the skill rows of one of them, and saving its direct grants. The rows and the save are the ones
// Slack Settings → Skills uses (skills/channel-picker.js), so both surfaces admit exactly the same
// people and skills. "Only me" is the viewer's personal tier (user-settings.js), which follows them
// into every conversation.
import { listChannels, getChannelMeta, getChannelEntry, getUser, patchChannelMeta } from "../config/store.js";
import { getOrgAccessGrants } from "../config/settings.js";
import { logChannelPolicyChange } from "../config/channel-audit.js";
import { activityChannelName } from "./activity-names.ts";
import { logEvent } from "../util/logger.js";
import { sharedSkillGrants } from "./access-grants.js";
import { setupConversation } from "./automations-view.js";
import { conversationViewers, isLiveMember } from "./dashboard-viewers.ts";
import { effectiveMeta } from "./effective-meta.js";
import { ensureChannelFolder } from "./folders.js";
import { getSkill, listProposals } from "./skills/catalog.js";
import { proposalDecider } from "./skills/authoring.js";
import { applyChannelSkillSelection, channelSkillRows, skillSelectionDiff } from "./skills/channel-picker.js";
import { channelSkillGrants, templateOfMeta } from "./skills/templates.js";
import { UserSettingsError, personalSkillPicker, savePersonalSkills } from "./user-settings.js";

export const PERSONAL_SKILLS_ID = "me";
const isDM = (entry) => Boolean(entry?.isDM || entry?.type === "im" || /^D[A-Z0-9]+$/.test(entry?.channelId || ""));
const MAX_SELECTED = 500;

/**
 * A DM following an organization DM template (user/admin) takes its skills FROM the template
 * (effective-meta.js), so a direct edit would be a silent no-op. The first skill edit detaches it
 * to "custom" with the template's current values, exactly like Slack's DM mode switch does.
 */
export async function detachDmTemplateForSkills(entry, actor, source) {
  let before = null;
  const after = await patchChannelMeta(entry.slug, (current) => {
    if (!current?.isDM || current.workspaceLink || !["user", "admin"].includes(current.template)) return null;
    before = current;
    return { ...effectiveMeta(current), template: "custom" };
  });
  if (after && before) await logChannelPolicyChange({ channelId: entry.channelId, slug: entry.slug, actor, before, after, source });
  return after;
}

const PENDING_KINDS = {
  change: "Edit a skill", promote: "Share with the whole organization", delete: "Delete from the catalog",
  template: "Add to a skill template", feedback: "Feedback",
};

// Pending requests with the conversation whose members decide each ("" = an organization admin).
function pendingRows() {
  return listProposals({ status: "pending", limit: 1000 }).map((row) => ({ row, decidedIn: proposalDecider(row).channelId || "" }));
}

/**
 * Skill requests still waiting for a decision. For a conversation: every request filed FROM it,
 * plus the edits proposed for ITS OWN channel skills (which its members decide), shown to everyone
 * who may open it (the caller has already checked that). For "Only me": the viewer's own requests,
 * wherever they filed them. Read-only here — members decide in chat with skill_proposals `decide`,
 * admins there or in the admin UI — and never the proposed files, only what a member could already
 * read in the thread that filed it.
 */
export async function pendingSkillApprovals({ channelSlug = "", channelId = "", proposedBy = "" } = {}) {
  if (!channelSlug && !proposedBy) return [];
  const rows = pendingRows()
    .filter(({ row, decidedIn }) => proposedBy ? row.proposedBy === proposedBy : row.channelSlug === channelSlug || (Boolean(channelId) && decidedIn === channelId))
    .slice(0, 100);
  const names = new Map();
  for (const id of new Set(rows.map(({ row }) => row.proposedBy).filter(Boolean))) {
    names.set(id, String((await getUser(id).catch(() => null))?.name || id));
  }
  const channels = new Map();
  for (const id of new Set(rows.map(({ decidedIn }) => decidedIn).filter(Boolean))) {
    const entry = await getChannelEntry(id).catch(() => null);
    channels.set(id, `#${String(entry?.name || entry?.slug || id).replace(/^#+/, "")}`);
  }
  return rows.map(({ row, decidedIn }) => ({
    id: row.id, kind: row.kind, action: PENDING_KINDS[row.kind] || row.kind,
    skill: String(getSkill(row.slug)?.name || row.slug), key: row.slug, target: row.target || "",
    note: String(row.note || "").slice(0, 400), by: names.get(row.proposedBy) || "", createdAt: row.createdAt,
    decider: decidedIn ? (decidedIn === channelId ? "here" : "channel") : "admin", deciderChannel: channels.get(decidedIn) || "",
  }));
}

/**
 * Every conversation the viewer may configure: "Only me", their own DM, then channels. One on
 * another chat system is opened by the account the viewer holds there (dashboard-viewers.ts).
 */
export async function skillChannels(access, userId, { viewers } = {}) {
  const rows = [];
  const waiting = pendingRows();
  const waitingFor = (entry) => waiting.filter(({ row, decidedIn }) => row.channelSlug === entry.slug || decidedIn === entry.channelId).length;
  const who = viewers || await conversationViewers(access, userId);
  const entries = await listChannels();
  // Membership checks for private conversations are chat-system calls: a few at a time.
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(async (entry) => {
      const viewer = await who.in(entry, { list: true });
      // A conversation's skills are its members': the live member list, whatever its kind.
      if (!viewer || !await isLiveMember(viewer.access, entry, { list: true })) return null;
      const meta = await getChannelMeta(entry.slug);
      const dm = isDM(entry);
      if (dm && meta?.dmUserId && meta.dmUserId !== viewer.userId) return null; // only the viewer's OWN DM
      const effective = effectiveMeta({ ...meta, channelId: entry.channelId });
      const name = `${dm ? "Your direct messages" : `#${String(await activityChannelName(entry)).replace(/^#+/, "")}`}${who.suffix(entry)}`;
      return { channelId: entry.channelId, name, personal: dm, count: channelSkillGrants(effective).length, linked: Boolean(meta?.workspaceLink), pending: waitingFor(entry) };
    }));
    rows.push(...batch.filter(Boolean));
  }
  rows.sort((a, b) => Number(b.personal) - Number(a.personal) || a.name.localeCompare(b.name));
  const mine = await personalSkillPicker(userId, access.user?.isAdmin === true).catch(() => ({ selected: [] }));
  return [{ channelId: PERSONAL_SKILLS_ID, name: "Only me — every conversation", personal: true, count: mine.selected.length, linked: false, pending: waiting.filter(({ row }) => row.proposedBy === userId).length }, ...rows];
}

function sourceOf(row) {
  if (row.direct) return "channel";
  if (row.inherited) return "organization";
  if (row.template) return "template";
  if (row.scoped) return "repository";
  return "";
}

/** One conversation opened for its skills: its live members only (setupConversation). */
export const skillsConversation = setupConversation;

/** The rows the page renders for one conversation, for the account that opened it (skillsConversation). */
export async function channelSkillsView(access, userId, entry) {
  const stored = (await getChannelMeta(entry.slug)) || {};
  const meta = { ...effectiveMeta(stored), channelId: entry.channelId };
  const userIsAdmin = access.user?.isAdmin === true;
  const pending = await pendingSkillApprovals({ channelSlug: entry.slug, channelId: entry.channelId });
  if (stored.workspaceLink) {
    // A linked conversation shares the source's setup: its skills are edited there.
    return { kind: "channel", editable: false, pending, linked: { name: String(stored.workspaceLink.name || stored.workspaceLink.slug || "another conversation") }, skills: [] };
  }
  const template = templateOfMeta(meta);
  const organization = getOrgAccessGrants().skills || [];
  const notLoaded = sharedSkillGrants({ organization, channel: channelSkillGrants(meta), lookupSkill: getSkill }).skipped.map((item) => item.name);
  return {
    kind: "channel", editable: true, linked: null, pending,
    template: template ? String(template.name || template.slug) : "",
    dmTemplate: Boolean(stored.isDM && ["user", "admin"].includes(stored.template)),
    notLoaded,
    skills: channelSkillRows(meta, { userId, userIsAdmin }).map((row) => ({
      key: row.key, name: row.name, description: String(row.description || "").slice(0, 600),
      selected: Boolean(row.active), locked: Boolean(row.active && !row.direct), source: sourceOf(row),
    })),
  };
}

/**
 * The person's own skills ("Only me" / Settings → Skills): their own grants to switch on and off,
 * the skills their departments make available (badged with the department) and, locked on, the
 * ones their departments make always active — a department skill is never shown as personal.
 */
export async function personalSkillsView(userId, isAdmin) {
  const picker = await personalSkillPicker(userId, isAdmin);
  const mine = new Set(picker.selected.map((slug) => slug.toLowerCase()));
  const named = (names = []) => names.join(", ");
  const rows = picker.options.map((option) => {
    const selected = mine.has(option.key.toLowerCase());
    const department = named(option.departments);
    return { key: option.key, name: option.label, description: String(option.description || "").slice(0, 600),
      selected, locked: false, source: selected ? (department ? "department-available" : "personal") : department ? "department-available" : "", ...(department ? { department } : {}) };
  });
  const locked = (picker.departmentActive || []).map((grant) => ({ key: grant.key, name: grant.label, description: String(grant.description || "").slice(0, 600),
    selected: true, locked: true, source: "department", department: named(grant.departments) }));
  return {
    kind: "personal", editable: true, linked: null, template: "", notLoaded: picker.foreign,
    lapsed: picker.lapsed || [],
    pending: await pendingSkillApprovals({ proposedBy: userId }),
    skills: [...locked, ...rows].sort((a, b) => Number(b.selected) - Number(a.selected) || a.name.localeCompare(b.name)),
  };
}

const refuse = (message, status = 400) => Object.assign(new Error(message), { status, userFacing: true });

/**
 * Save the picked direct grants of one conversation (or the viewer's own tier for "me").
 * `selected` lists the skills that should be on and directly added; locked rows (organization,
 * template) are ignored. `authorize` re-checks the session right before writing.
 */
export async function saveSkillSelection(access, userId, channelId, selected, { authorize = async () => {}, viewers } = {}) {
  if (!Array.isArray(selected) || selected.length > MAX_SELECTED || !selected.every((slug) => typeof slug === "string" && slug.length <= 200)) throw refuse("Choose skills from the list.");
  if (channelId === PERSONAL_SKILLS_ID) {
    const { added, removed } = await savePersonalSkills(userId, access.user?.isAdmin === true, selected, { authorize, via: "activity_skills" }).catch((error) => { throw error instanceof UserSettingsError ? refuse(error.message, error.status) : error; });
    return { added, removed };
  }
  // From here on the editor is the account that opened the conversation (the viewer's own on
  // another chat system), with that account's rank.
  const opened = await skillsConversation(access, userId, channelId, { viewers });
  const entry = opened.entry;
  userId = opened.userId;
  const isAdmin = opened.access.user?.isAdmin === true;
  let meta = await getChannelMeta(entry.slug);
  if (!meta) throw refuse("This conversation isn't registered with the gateway yet.", 404);
  if (meta.workspaceLink) throw refuse("This conversation shares another conversation's setup. Change its skills there.", 409);
  const view = channelSkillRows({ ...effectiveMeta(meta), channelId: entry.channelId }, { userId, userIsAdmin: isAdmin });
  const locked = new Set(view.filter((row) => row.active && !row.direct).map((row) => row.key.toLowerCase()));
  const picked = [...new Map(selected.filter((slug) => !locked.has(slug.toLowerCase())).map((slug) => [slug.toLowerCase(), slug])).values()];
  const pending = skillSelectionDiff(effectiveMeta(meta).skills || [], picked);
  if (!pending.added.length && !pending.removed.length) return { added: [], removed: [] };
  await authorize();
  const detached = await detachDmTemplateForSkills(entry, userId, "activity-skills");
  if (detached) meta = detached;
  let result;
  try {
    result = await applyChannelSkillSelection(entry.slug, { ...meta, channelId: entry.channelId }, picked, { userId, userIsAdmin: isAdmin });
  } catch (error) { throw error.refused ? refuse(error.message) : error; }
  const after = await getChannelMeta(entry.slug);
  await ensureChannelFolder(entry.slug, effectiveMeta(after));
  if (result.added.length) await logEvent("skill_granted", { channel: entry.channelId, slug: entry.slug, skills: result.added, author: userId, via: "activity_skills" });
  if (result.removed.length) await logEvent("skill_revoked", { channel: entry.channelId, slug: entry.slug, skills: result.removed, author: userId, via: "activity_skills" });
  return result;
}
