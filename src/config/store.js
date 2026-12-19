import { assertSpendingLimitUpdate } from "../ee/channel-spending.js";
import { requireEnterpriseFeature } from "../ee/feature-entitlements.js";
// Config store — the single source of truth for users, the channel index, and per-channel meta.
// Backed by SQLite (see ../db). Functions keep their original async signatures so the ~40 call
// sites are unchanged; the underlying reads/writes are synchronous SQLite calls that resolve
// immediately. Config that stays as JSON (settings.json, mcp-catalog.json, the per-channel
// .claude/settings.json lockdown file) is handled elsewhere — not here.
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import {
  gatewayRoot,
  configDir,
  channelsDir,
  logsDir,
  channelFolder,
  slugify,
} from "./paths.js";
import { getDb, toJson, fromJson } from "../db/index.js";
import { assertApprovedEnginesUpdate, assertChannelEngineApproved } from "../gateway/channel-engines.js";
import { conversationEngine } from "../gateway/effective-meta.js";
import { assertRegistrationCapacity } from "../ee/registration-limits.js";
import { adminUserAuthorityChanged } from "./admin-accounts.js";
import { isApiPrincipal } from "./api-principal.js";
// Retired integrations' fields are dropped on the way IN, so a record can never be re-saved with
// one and no listing has to remember to mask it (see ./dead-fields.js).
import { foldRetiredConnectionLists, stripDeadFields } from "./dead-fields.js";
import { CONNECTION_LIST_KEY, retiredConnectionLists } from "./connection-list.ts";
import { logChannelPolicyChange } from "./channel-audit.js";
import { isRetiredEngineId } from "../engines/retired.js";
import { currentModel } from "../engines/retired-models.ts";
import { coherentLicensePool } from "../engines/registry.js";
import { emitConfigChange } from "./change-events.js";
import { DEFAULT_PLATFORM, isPlatformId, platformFolderNames } from "../platforms/registry.js";
import { channelAccessOf, channelSettingsDefaults } from "./channel-settings.ts";
import { createWorkspaceProjectionReader, workspaceProjection, workspaceSetup, WORKSPACE_FIELDS } from "./workspace-links.js";
const PLATFORM_FOLDER_NAMES = new Set(platformFolderNames());

// `nudges` moved from conversation metadata to user records. Retire this shape-specific key only
// at the channel boundary; unlike stripDeadFields(), this is also safe on internal reads because it
// is not a secret-retirement policy (some tests intentionally prove old secrets survive until a
// write while listing maskers still hide them).
//
// A channel default naming a RETIRED harness (engines/retired.js) is dropped the same way, on reads
// and writes alike: the conversation follows the gateway default again, and its model and effort —
// that harness's own values, meaningless to any other — go with it. Without this the stored id
// reaches the policy check below as an unknown engine and refuses the save, and a new-channel
// template that still names it refuses every registration.
//
// The retired per-harness connection list is FOLDED here, on reads and writes alike: a record that
// still stores `allowedCodexMcps` beside `allowedMcps` reads as their union under `allowedMcps`
// (./connection-list.ts), and is stored as that one list by its next write.
function stripRetiredChannelFields(meta) {
  let record = meta;
  if (!record) return record;
  record = foldRetiredConnectionLists(record);
  if (Object.hasOwn(record, "nudges")) {
    const { nudges: _retired, ...rest } = record;
    record = rest;
  }
  // The retired "everyone" access mode reads, and is rewritten, as "approved" (channelAccessOf).
  if (Object.hasOwn(record, "access") && record.access !== channelAccessOf(record)) {
    record = { ...record, access: channelAccessOf(record) };
  }
  if (isRetiredEngineId(record.engine)) {
    const { engine: _engine, model: _model, effort: _effort, ...rest } = record;
    record = rest;
  }
  // A default model the gateway retired (engines/retired-models.ts) reads, and is stored by the
  // record's next write, as its successor; a provider license's own model ids are kept.
  if (typeof record.model === "string" && record.model && currentModel(record.model, record.engine || "") !== record.model) {
    record = { ...record, model: currentModel(record.model, record.engine || "") };
  }
  return record;
}

// ── Bootstrap ───────────────────────────────────────────────────────────────
// Create the runtime dirs and open/migrate the database. Idempotent: safe every boot.
export async function ensureRoot() {
  await mkdir(configDir(), { recursive: true });
  await mkdir(channelsDir(), { recursive: true });
  await mkdir(logsDir(), { recursive: true });
  getDb(); // opens the DB, runs migrations, performs the one-time legacy import
  return gatewayRoot();
}

// ── Users (global) ────────────────────────────────────────────────────────────
// Shape: { "<platformUserId>": { name, composioToken, isAdmin, approved,
//          nudges, replyMentions, skills[], allowedMcps[] } }
// `allowedMcps` is the person's ONE list of selected catalog connections; a record that still
// stores the retired per-harness twin reads as the union of both (./connection-list.ts).
export async function getUsers() {
  const rows = getDb().prepare("SELECT user_id, data FROM users").all();
  const out = {};
  for (const r of rows) out[r.user_id] = foldRetiredConnectionLists(fromJson(r.data, {}));
  return out;
}

export async function getUser(userId) {
  const row = getDb().prepare("SELECT data FROM users WHERE user_id = ?").get(userId);
  return row ? foldRetiredConnectionLists(fromJson(row.data, null)) : null;
}

// Merge a patch into one user record (create if absent). Returns the saved record.
// A synchronous patch function runs under the write lock; returning null leaves the row untouched.
// `approved` = on the approved-users list / cleared to use the bot. New users default to false
// (an admin approves them); the seeded MIF roster is approved.
export async function setUser(userId, patch) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT data FROM users WHERE user_id = ?").get(userId);
    if (!row && !isApiPrincipal(userId)) assertRegistrationCapacity("users", db);
    // Folded before the patch applies: a patch that replaces the one list must not have the
    // record's retired twin unioned back into it by the write below.
    const existing = row ? foldRetiredConnectionLists(fromJson(row.data, {})) : null;
    const values = typeof patch === "function" ? patch(existing) : patch;
    if (values === null) { db.exec("COMMIT"); return existing; }
    const next = {
      name: "", composioToken: "", isAdmin: false,
      approved: false, replyMentions: false, skills: [], allowedMcps: [],
      ...existing,
    };
    for (const [key, value] of Object.entries(values || {})) {
      if (value !== undefined) next[key] = value;
    }
    const saved = stripDeadFields(next);
    db.prepare("INSERT INTO users(user_id, data) VALUES(?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data")
      .run(userId, toJson(saved));
    adminUserAuthorityChanged(db, userId, existing, saved);
    db.exec("COMMIT");
    emitConfigChange("user", { userId });
    return saved;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
}

export async function isAdmin(userId) {
  return Boolean((await getUser(userId))?.isAdmin);
}

// Admin rank of a run's AUTHOR: a stored admin, or the HTTP run API principal, whose key is an
// admin credential (config/api-principal.js). Only for "who asked for this work" — never for who
// clicked, approved or signed in, where the API principal can never appear and must never count.
export async function isAdminPrincipal(userId) {
  return isApiPrincipal(userId) || (await isAdmin(userId));
}

// The record change of a person approved (or un-approved) BY A PERSON: the admin dashboard's
// Users page and the admin-only "Approve as a ChannelGate user?" card write exactly this through
// setUser, so the two can never drift. A manual decision also switches domain auto-approval off
// for someone un-approved, and clears the mark of an earlier automatic approval.
export function manualApprovalPatch(approved) {
  return { approved: Boolean(approved), autoApprovalBlocked: !approved, approvalSource: "manual", approvalDomain: "" };
}

// Approved = on the approved-users list. Admins are implicitly approved.
export async function isApproved(userId) {
  const u = await getUser(userId);
  return Boolean(u?.approved || u?.isAdmin);
}

// The ids among `ids` that are neither an admin nor an approved user (a person the gateway has no
// record of included). Synchronous on purpose: the audited channel-settings write asks from inside
// its write transaction (./channel-settings-service.ts), where nothing may yield.
export function notApprovedUserIds(ids = []) {
  const read = getDb().prepare("SELECT data FROM users WHERE user_id = ?");
  return ids.filter((id) => {
    const user = fromJson(read.get(String(id))?.data, null);
    return !(user?.approved || user?.isAdmin);
  });
}

// The organization admins among `ids`. Synchronous for the same reason: narrowing a conversation's
// policy decides inside the write transaction which named members stay (./named-members.ts).
export function adminUserIdsAmong(ids = []) {
  const read = getDb().prepare("SELECT data FROM users WHERE user_id = ?");
  return ids.filter((id) => Boolean(fromJson(read.get(String(id))?.data, null)?.isAdmin));
}

// The same two answers read synchronously, for a caller that must judge an account's standing on
// what is stored at that instant — inside a write transaction, or directly before one with no
// await in between (gateway/settings/authority.ts).
export function userRolesNow(userId) {
  const row = getDb().prepare("SELECT data FROM users WHERE user_id = ?").get(userId);
  const user = row ? fromJson(row.data, null) : null;
  return { isAdmin: Boolean(user?.isAdmin), isApproved: Boolean(user?.approved || user?.isAdmin) };
}

export async function getComposioToken(userId) {
  return (await getUser(userId))?.composioToken || "";
}

// ── Channels index (global) ─────────────────────────────────────────────────
// Shape: { "<channelId>": { slug, name, type, isDM, platform } }
export async function getChannelsIndex() {
  const rows = getDb().prepare("SELECT channel_id, data FROM channels").all();
  const out = {};
  for (const r of rows) out[r.channel_id] = fromJson(r.data, {});
  return out;
}

export async function getChannelEntry(channelId) {
  const row = getDb().prepare("SELECT data FROM channels WHERE channel_id = ?").get(channelId);
  return row ? fromJson(row.data, null) : null;
}

// The stored rows as they are, for a synchronous render path that cannot await the projections
// above (the Slack reply menu's sudo shortcut): no parsing, no template or folder-owner
// projection, no retired-field stripping. Anything that DECIDES from a record uses
// getChannelEntry() / getChannelMeta().
export function channelIndexRow(channelId) {
  return getDb().prepare("SELECT slug, data FROM channels WHERE channel_id = ?").get(channelId);
}

export function channelMetaRow(slug) {
  return getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug);
}

// Every stored conversation record as its raw JSON text, for a one-time pass that must tell a
// record it cannot read from an empty one (gateway/guest-list-cleanup.ts).
export function channelMetaRows() {
  return getDb().prepare("SELECT slug, data FROM channel_meta ORDER BY slug").all();
}

// Conversation kinds Slack actually reports on a message event. A stored value outside this set
// (missing, legacy, or a membership-event letter) is "unknown", and unknown is treated as PRIVATE
// everywhere downstream (see slack/conversation-privacy.ts) — so it must never be
// manufactured into a definite "channel".
const KNOWN_CHANNEL_TYPES = new Set(["channel", "group", "mpim", "im"]);
// The private kinds a stored public "channel" may still become: Slack converts a public channel
// to a private one, and a row written before the kind was read from Slack can say "channel" for a
// conversation that was private all along. Moving that way only ever hides a name, so it is the
// one change of a known type this function accepts.
const PRIVATE_CHANNEL_TYPES = new Set(["group", "mpim"]);

// Register (or update) a conversation in the index, allocating a stable slug once.
//
// The stored `type` is a SECURITY value, not cosmetic: it decides whether a private channel's name
// may appear in someone's App Home. It is therefore write-once-wins — an already-known type is
// never overwritten by a later caller, except in the safe direction: a stored public "channel"
// becomes "group"/"mpim" when a caller reports the private kind (Slack's own event or
// conversations.info, or the App Home's privacy check in src/slack/conversation-privacy.ts). Synthetic events (a slash command, a 🤖 reaction, an App
// Home open) carry no real `channel_type`, and the old "default to channel" behaviour let one of
// them relabel a stored "group"/"mpim" as a public channel. An unknown type stays "" so it fails
// closed instead of pretending to be public.
export async function upsertChannelEntry(channelId, { name, type, isDM, platform } = {}) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT slug, data FROM channels WHERE channel_id = ?").get(channelId);
    const existing = row ? fromJson(row.data, {}) : null;
    if (!row) assertRegistrationCapacity("channels", db);
    let slug = row?.slug || slugify(name, channelId);
    // The collision loop runs whenever the slug was NEWLY computed — not only for brand-new
    // rows: a legacy row imported with an empty slug lands here too, and skipping the loop for
    // it would make every message throw on the unique index if the name collides. Numbering
    // starts at -2, matching migration 8's repair (base, base-2, base-3 …).
    if (!row?.slug) {
      const desired = slug;
      const suffix = `${desired}-${String(channelId).toLowerCase()}`;
      const takenByOther = (candidate) => {
        const hit = db.prepare("SELECT channel_id FROM channels WHERE slug = ?").get(candidate);
        return hit && hit.channel_id !== channelId;
      };
      for (let n = 1; takenByOther(slug); n++) {
        slug = n === 1 ? suffix : `${suffix}-${n}`;
      }
    }
    const entry = {
      slug,
      name: name ?? existing?.name ?? channelId,
      // Keep a type we already know; only fill in (or upgrade) one we don't.
      type: KNOWN_CHANNEL_TYPES.has(existing?.type) && !(existing.type === "channel" && PRIVATE_CHANNEL_TYPES.has(type))
        ? existing.type
        : (KNOWN_CHANNEL_TYPES.has(type) ? type : existing?.type ?? type ?? ""),
      isDM: isDM ?? existing?.isDM ?? false,
      // Which chat surface this conversation lives on. Write-once like `type`, and for the same
      // reason: it decides which reply modes and which operating-manual text the channel gets, and
      // a synthetic event carrying no platform must never relabel a live channel. Rows that predate
      // multi-platform support have no value and resolve to Slack (DEFAULT_PLATFORM) on read —
      // there was no other surface when they were written.
      platform: isPlatformId(existing?.platform)
        ? existing.platform
        : (isPlatformId(platform) ? platform : existing?.platform ?? platform ?? ""),
    };
    db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES(?, ?, ?) ON CONFLICT(channel_id) DO UPDATE SET slug = excluded.slug, data = excluded.data")
      .run(channelId, slug, toJson(entry));
    db.exec("COMMIT");
    return entry;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// ── Channel meta (per channel, keyed by slug) ───────────────────────────────
// Shape: { channelId, name, type, isDM, platform, allowedUsers[], allowedMcps[],
//          skills[], adminMode, ... }
// The fields, their starting values and their order are the field table's (./channel-settings.ts);
// only the chat surface is resolved here, because the table imports nothing.
export function defaultChannelMeta({ channelId, name, type, isDM, platform }) {
  return channelSettingsDefaults({
    channelId, name, type, isDM,
    platform: isPlatformId(platform) ? platform : DEFAULT_PLATFORM,
  });
}

function workspaceRows() {
  return getDb().prepare("SELECT slug, data FROM channel_meta ORDER BY rowid").all()
    .map((row) => ({ slug: row.slug, meta: stripRetiredChannelFields(fromJson(row.data, {})) }));
}

// Every metadata read projects the whole store (a conversation inherits its folder owner's
// setup), so building that snapshot per read made one read cost a parse of every row plus a
// folder resolution (realpaths, a settings read) for every conversation. Hot paths read every
// conversation, which on a 191-conversation deployment pinned the event loop until Slack's
// Socket Mode missed its pings and reconnected — and a reconnect queues more of the same reads.
// The snapshot is reused while the stored rows are unchanged (a trigger counts every channel_meta
// write, from any module or process) and for at most WORKSPACE_SNAPSHOT_TTL_MS, which bounds
// how long a change OUTSIDE the rows (a custom folder deleted, the allowlisted root narrowed)
// takes to reach the owner projection. The projection itself is recomputed on every read, so DM
// template changes apply at once. A run's folder is still resolved and re-checked at its own
// spawn; saves project from their own transaction's snapshot and never from this one.
export const WORKSPACE_SNAPSHOT_TTL_MS = 1000;
let workspaceSnapshot = null;

function channelMetaVersion(db) {
  return db.prepare("SELECT version FROM channel_meta_version WHERE id = 1").get()?.version ?? null;
}

async function workspaceReader() {
  const { createWorkDirResolver } = await import("../gateway/folders.js");
  const db = getDb();
  // Inside an open transaction the rows may be uncommitted and the counter may roll back to a
  // value a later, different write reuses: read that transaction's own view and keep nothing.
  if (db.isTransaction) return createWorkspaceProjectionReader(workspaceRows(), createWorkDirResolver());
  const version = channelMetaVersion(db);
  const now = Date.now();
  const fresh = workspaceSnapshot && workspaceSnapshot.db === db && version !== null
    && workspaceSnapshot.version === version && now - workspaceSnapshot.at < WORKSPACE_SNAPSHOT_TTL_MS;
  if (fresh) return workspaceSnapshot.read;
  const read = createWorkspaceProjectionReader(workspaceRows(), createWorkDirResolver());
  workspaceSnapshot = { db, version, at: now, read };
  return read;
}

// Tests and maintenance code that change folders or the allowlisted root outside channel_meta
// and must observe it before the TTL passes.
export function resetWorkspaceSnapshot() {
  workspaceSnapshot = null;
}

export async function getChannelMeta(slug) {
  return (await workspaceReader())(slug);
}

// `rows` is the write transaction's one snapshot of every conversation and `effectiveWorkDir` its
// one work-folder resolver (createWorkDirResolver): BEGIN IMMEDIATE holds the write lock, so
// nothing changes between the projections a save compares.
function prepareWorkspaceSave(slug, current, next, rows, effectiveWorkDir, channelScopedSkills) {
  delete next.workspaceLink;
  // Link is derived from the folder, never accepted from a caller.
  delete next.workspaceOwnerSlug;
  delete next.workspaceOrigin;
  delete next.workspacePolicyIsDM;
  if (typeof current?.workspacePolicyIsDM === "boolean") next.workspacePolicyIsDM = current.workspacePolicyIsDM;
  if (current && current.workDir === next.workDir) {
    if (current.workspaceOwnerSlug) next.workspaceOwnerSlug = current.workspaceOwnerSlug;
    if (current.workspaceOrigin) next.workspaceOrigin = current.workspaceOrigin;
  }
  // Resolve an existing default workspace before applying the custom-directory allowlist.
  // The hint comes from stored assignments, never caller-supplied ownership metadata.
  if (next.workDir && (!current || current.workDir !== next.workDir)) {
    const assigned = rows.find((row) => row.slug !== slug && effectiveWorkDir(row.slug, { ...row.meta, cleanMode: false }) === next.workDir.trim());
    if (assigned) {
      const source = workspaceProjection(assigned.slug, assigned.meta, rows, effectiveWorkDir);
      next.workspaceOwnerSlug = source.workspaceOwnerSlug || assigned.slug;
      next.workspaceOrigin = source.workspaceOrigin || { slug: next.workspaceOwnerSlug, platform: source.workspaceLink?.platform || source.platform };
    }
  }
  const cwd = effectiveWorkDir(slug, { ...next, cleanMode: false });
  const oldCwd = current && effectiveWorkDir(slug, { ...current, cleanMode: false });
  if (current && oldCwd === cwd) {
    if (current.workspaceOwnerSlug) next.workspaceOwnerSlug = current.workspaceOwnerSlug;
  } else {
    const peer = rows.find((row) => row.slug !== slug && effectiveWorkDir(row.slug, { ...row.meta, cleanMode: false }) === cwd);
    if (peer) next.workspaceOwnerSlug = workspaceProjection(peer.slug, peer.meta, rows, effectiveWorkDir).workspaceOwnerSlug || peer.slug;
  }
  const candidates = rows.map((row) => row.slug === slug ? { slug, meta: next } : row);
  if (!candidates.some((row) => row.slug === slug)) candidates.push({ slug, meta: next });
  const projected = workspaceProjection(slug, next, candidates, effectiveWorkDir);
  const previous = current && workspaceProjection(slug, current, rows, effectiveWorkDir);
  if (!projected.workspaceLink && previous?.workspaceLink) {
    projected.skills = retainWorkspaceSectionSkills(projected, previous.workspaceLink.channelId, channelScopedSkills);
    if (projected.isDM) projected.template = "custom";
  }
  if (projected.workspaceLink && previous?.workspaceLink?.slug === projected.workspaceLink.slug
      && current?.workDir === next.workDir) {
    for (const field of WORKSPACE_FIELDS) {
      if (JSON.stringify(next[field]) !== JSON.stringify(projected[field])) {
        throw Object.assign(new Error(`This setting is linked to ${projected.workspaceLink.name}. Edit the source conversation's shared setup, or choose a separate working folder.`),
          { code: "workspace_setting_linked", status: 409, statusCode: 409 });
      }
    }
  }
  if (projected.workspaceLink) {
    const source = rows.find((row) => row.slug === projected.workspaceLink.slug);
    projected.workspaceOrigin = source?.meta.workspaceOrigin || { slug: projected.workspaceLink.slug, platform: projected.workspaceLink.platform };
  }
  delete projected.workspaceLink;
  return projected;
}

// Section grants are implicit while linked. On separation they become explicit grants so
// changing the section identity does not silently revoke the folder's existing skills.
function retainWorkspaceSectionSkills(meta, channelId, channelScopedSkills) {
  const off = new Set((meta.skillsOff || []).map((name) => name.toLowerCase()));
  return [...new Set([...(meta.skills || []), ...channelScopedSkills(channelId).filter((name) => !off.has(name.toLowerCase()))])];
}

// Keep a fallback snapshot for explicit unlinking or an owner moving to another folder.
// Normal reads always project the live owner; snapshots never override a live source.
function snapshotWorkspaceFollowers(db, slug, current, next, rows, effectiveWorkDir, channelScopedSkills) {
  if (!current) return [];
  if (workspaceProjection(slug, current, rows, effectiveWorkDir).workspaceLink) return [];
  const changed = [];
  const oldCwd = effectiveWorkDir(slug, { ...current, cleanMode: false });
  const sameFolder = oldCwd === effectiveWorkDir(slug, { ...next, cleanMode: false });
  const setup = workspaceSetup(sameFolder ? next : current);
  // Each follower is selected from the same pre-write snapshot, including after an earlier
  // follower has been saved. Reuse its directory observations without caching next/current.
  const readFollower = createWorkspaceProjectionReader(rows, effectiveWorkDir);
  for (const row of rows) {
    if (row.slug === slug || readFollower(row.slug).workspaceLink?.slug !== slug) continue;
    const copy = { ...row.meta, workspaceOwnerSlug: slug, workspaceOrigin: current.workspaceOrigin || { slug, platform: current.platform } };
    for (const field of WORKSPACE_FIELDS) {
      if (Object.hasOwn(setup, field)) copy[field] = setup[field];
      else delete copy[field];
    }
    copy.workspacePolicyIsDM = current.workspacePolicyIsDM ?? Boolean(current.isDM || current.type === "im");
    if (!sameFolder) {
      copy.skills = retainWorkspaceSectionSkills(copy, current.channelId, channelScopedSkills);
      if (copy.isDM) copy.template = "custom";
    }
    if (JSON.stringify(copy) === JSON.stringify(row.meta)) continue;
    db.prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(toJson(copy), row.slug);
    changed.push(row.slug);
  }
  return changed;
}

// A write that stores a record in the retired two-list shape as ONE list (./connection-list.ts)
// names both old lists in a `channel_meta_changed` row of its own, whichever writer it was: a
// membership sync, a rename and a registration rewrite the record as surely as a settings save,
// and after that write the retired list is gone. The row diffs only the connection lists (the
// writer's own change is its own business, audited where it is audited), with actor "system".
// A caller that takes the stored row (`onStored`) names the fold in its own audit row instead
// (config/channel-settings-service.ts), so the fold is never named twice. A conversation that
// follows another one's work-folder setup read the owner's list, not its own: nothing to name.
export const CONNECTION_LIST_FOLD_ACTOR = "system";
export const CONNECTION_LIST_FOLD_SOURCE = "connection-list-fold";
function connectionListFoldAudit(slug, stored, next, linked) {
  const retired = stored && !linked ? retiredConnectionLists(stored) : null;
  if (!retired) return null;
  return () => logChannelPolicyChange({
    channelId: String(next?.channelId || stored.channelId || ""),
    slug,
    actor: CONNECTION_LIST_FOLD_ACTOR,
    before: retired,
    after: { [CONNECTION_LIST_KEY]: Array.isArray(next?.[CONNECTION_LIST_KEY]) ? next[CONNECTION_LIST_KEY] : [] },
    source: CONNECTION_LIST_FOLD_SOURCE,
  }).catch((error) => console.warn(`[store] could not audit the connection list fold for ${slug}: ${error?.message || error}`));
}

// Gate policy writes at the store boundary so internal callers and tools share the same rules.
function validateChannelPolicy(current, next) {
  if (!Object.hasOwn(next, "monthlySpendingLimitUSD") && Object.hasOwn(current || {}, "monthlySpendingLimitUSD")) {
    next.monthlySpendingLimitUSD = current.monthlySpendingLimitUSD;
  }
  if (next.skillTemplate && next.skillTemplate !== current?.skillTemplate) requireEnterpriseFeature("skillTemplates");
  if (next.syncDriveFolder && next.syncDriveFolder !== current?.syncDriveFolder) requireEnterpriseFeature("driveSync");
  if (Object.hasOwn(next, "monthlySpendingLimitUSD")) next.monthlySpendingLimitUSD = assertSpendingLimitUpdate(current, next.monthlySpendingLimitUSD);
  if (next.skillRuntimeSwap === true && current?.skillRuntimeSwap !== true) requireEnterpriseFeature("skillModelRouting");
  if (next.codexAuthSource === "channel" && current?.codexAuthSource !== "channel") requireEnterpriseFeature("channelCodexLogin");
  // A whole-record save omitting an existing restriction must not clear it by accident.
  if (!Object.hasOwn(next, "approvedEngines") && Object.hasOwn(current || {}, "approvedEngines")) {
    next.approvedEngines = current.approvedEngines;
  }
  if (Object.hasOwn(next, "approvedEngines")) {
    next.approvedEngines = assertApprovedEnginesUpdate(current, next.approvedEngines);
  }
  if (next.engine && next.engine !== current?.engine) assertChannelEngineApproved(next, next.engine);
  // Clearing the channel default is a harness change too: the channel then runs what it inherits
  // (a DM template's harness, else the gateway default). Refuse it when Approved harnesses leave
  // that out, from every surface (Slack Settings, the /model wizard's "Use defaults", Teams
  // Settings, typed commands). Only a clear that actually moves the channel is asked: a stored
  // default that already resolved to the inherited harness (say, a deleted license) changes nothing.
  if (current?.engine && !next.engine) {
    const inherited = conversationEngine({ ...next, engine: "", licensePool: "" });
    if (inherited !== conversationEngine(current)) assertChannelEngineApproved(next, inherited);
  }
  // The license pool belongs to the license it was chosen beside: no license, no pool, and never a
  // license of the other harness or one that no longer exists.
  if (Object.hasOwn(next, "licensePool") || Object.hasOwn(current || {}, "licensePool")) {
    next.licensePool = coherentLicensePool(next.licensePool, next.engine);
  }
  if (next.codexAuthSource === "channel" && next.codexAuthSource !== current?.codexAuthSource) {
    assertChannelEngineApproved(next, "codex-channel");
  }
  return next;
}

export async function saveChannelMeta(slug, meta) {
  const { channelScopedSkills } = await import("../gateway/skills/templates.js");
  const { createWorkDirResolver } = await import("../gateway/folders.js");
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug);
    const current = row ? fromJson(row.data, null) : null;
    const rows = workspaceRows();
    const effectiveWorkDir = createWorkDirResolver();
    // Whole-record configuration saves may have been prepared before a Slack lifecycle event.
    // Only atomic lifecycle patches can change admission; stale saves cannot undo a removal.
    const input = { ...meta };
    if (current) {
      for (const field of ["archived", "archivedAt", "archivedReason", "archivedGroups", "botMembership", "botMembershipEventTs"]) {
        if (Object.hasOwn(current, field)) input[field] = current[field];
        else delete input[field];
      }
    }
    const record = validateChannelPolicy(current, prepareWorkspaceSave(slug, current, stripDeadFields(stripRetiredChannelFields(input)), rows, effectiveWorkDir, channelScopedSkills));
    const followers = snapshotWorkspaceFollowers(db, slug, current, record, rows, effectiveWorkDir, channelScopedSkills);
    const foldAudit = connectionListFoldAudit(slug, current, record, Boolean(current && workspaceProjection(slug, stripRetiredChannelFields(current), rows, effectiveWorkDir).workspaceLink));
    db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?) ON CONFLICT(slug) DO UPDATE SET data = excluded.data")
      .run(slug, toJson(record));
    db.exec("COMMIT");
    emitConfigChange("channel-meta", { slug });
    for (const follower of followers) emitConfigChange("channel-meta", { slug: follower });
    if (foldAudit) await foldAudit();
    return getChannelMeta(slug);
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
}

// Atomically merge a PARTIAL patch into one channel's meta. The read-modify-write runs inside a
// BEGIN IMMEDIATE transaction, which takes the SQLite write lock up front — so concurrent writers
// (the daemon and the spawned MCP server process share this DB) serialize instead of clobbering
// each other's whole-record saves. These fields ARE the security posture (adminMode, allowBash,
// allowedMcps…), so a lost update here is a lost lockdown change. `patch` is either an object of
// just the keys to change, or a SYNCHRONOUS function (currentMeta|null → partial) for updates that
// must derive from the current value (e.g. appending to allowedMcps); a function returning null
// aborts (nothing written — e.g. "channel not set up yet"). Returns the merged record, or null
// when aborted.
// `onStored`, when given, is handed the row exactly as it is stored (before any retired field is
// folded or dropped), inside the transaction and before the patch runs. The audited write uses it
// to name what a rewrite retired (config/channel-settings-service.ts); it must not change the row.
// Without it, a write that folds the retired connection list logs the fold itself
// (connectionListFoldAudit above).
export async function patchChannelMeta(slug, patch, { onStored = null } = {}) {
  const { channelScopedSkills } = await import("../gateway/skills/templates.js");
  const { createWorkDirResolver } = await import("../gateway/folders.js");
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug);
    const stored = row ? fromJson(row.data, {}) : null;
    if (onStored) onStored(stored);
    const current = stored ? stripRetiredChannelFields(stored) : null;
    const rows = workspaceRows();
    const effectiveWorkDir = createWorkDirResolver();
    const effectiveCurrent = current && workspaceProjection(slug, current, rows, effectiveWorkDir);
    // A linked conversation's projection shares the owner's nested values with `rows`, the
    // snapshot every later comparison in this transaction reads. The callback gets its own copy,
    // so an in-place edit lands in the record being saved (and is refused there when the setting
    // is linked) instead of rewriting what it is compared against.
    const base = typeof patch === "function" ? structuredClone(effectiveCurrent) : effectiveCurrent;
    const partial = typeof patch === "function" ? patch(base) : patch;
    if (partial == null) {
      db.exec("ROLLBACK");
      return null;
    }
    const next = validateChannelPolicy(current, prepareWorkspaceSave(slug, current, stripDeadFields(stripRetiredChannelFields({ ...(base || {}), ...partial })), rows, effectiveWorkDir, channelScopedSkills));
    const followers = snapshotWorkspaceFollowers(db, slug, current, next, rows, effectiveWorkDir, channelScopedSkills);
    const foldAudit = onStored ? null : connectionListFoldAudit(slug, stored, next, Boolean(effectiveCurrent?.workspaceLink));
    db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?) ON CONFLICT(slug) DO UPDATE SET data = excluded.data").run(slug, toJson(next));
    db.exec("COMMIT");
    emitConfigChange("channel-meta", { slug });
    for (const follower of followers) emitConfigChange("channel-meta", { slug: follower });
    if (foldAudit) await foldAudit();
    return getChannelMeta(slug);
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaction already gone */
    }
    throw e;
  }
}

// List all known channels by reading the index plus their meta (for the admin UI).
export async function listChannels() {
  const index = await getChannelsIndex();
  const readWorkspace = await workspaceReader();
  const out = [];
  for (const [channelId, entry] of Object.entries(index)) {
    const meta = readWorkspace(entry.slug);
    out.push({ channelId, ...entry, meta });
  }
  return out;
}

// Recover folders that exist on disk but might be missing from the index (defensive).
// The channels root is one level of PLATFORM folders (slack/, teams/, google-chat/) with the
// per-channel folders beneath them, so this descends one level and returns { slug, platform }.
export async function listChannelFolders() {
  const out = [];
  let platforms = [];
  try {
    platforms = (await readdir(channelsDir(), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return out;
  }
  for (const platform of platforms) {
    if (!PLATFORM_FOLDER_NAMES.has(platform)) continue;
    try {
      for (const d of await readdir(path.join(channelsDir(), platform), { withFileTypes: true })) {
        if (d.isDirectory()) out.push({ slug: d.name, platform });
      }
    } catch {
      /* platform folder vanished */
    }
  }
  return out;
}

export { channelFolder };
