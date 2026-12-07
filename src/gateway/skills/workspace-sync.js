// Daemon-owned convergence for durable, locally visible skills. MCP processes only commit
// catalog/grant changes; the daemon observes them here, so two processes never prune each
// other's in-progress materialization. Personal grants belong to individual runs, never here.
import { workspaceSetup } from "../../config/workspace-links.js";
import { createHash } from "node:crypto";
import { listChannels, getChannelMeta } from "../../config/store.js";
import { getOrgAccessGrants } from "../../config/settings.js";
import { platformFolderName } from "../../platforms/registry.js";
import { listSkills, listTemplates } from "./catalog.js";
import { channelSkillGrants } from "./templates.js";
import { withDependencies } from "./resolve.js";
import { runInPass, passEntitlement } from "./pass-scope.ts";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

let lastFingerprint = "";
let pending = Promise.resolve();
// Signature of the inputs each workspace was last materialized from. A non-forced pass skips a
// channel whose signature is unchanged: a membership flip (pending ↔ member on every Socket Mode
// disconnect/reconnect) changes the PASS fingerprint without changing any folder's inputs, and
// used to rebuild every workspace twice per hiccup. Forced and targeted passes always rebuild.
const materialized = new Map();

async function snapshot() {
  const channels = (await listChannels()).filter((channel) => channel.meta && !channel.meta.archived && channel.meta.botMembership !== "pending");
  const organization = getOrgAccessGrants();
  const shared = digest({
    organization,
    templates: listTemplates(),
    skillTemplatesEnabled: passEntitlement("skillTemplates"),
    // No file bytes or private skills are needed to detect effective revision changes.
    catalog: listSkills({ viewer: "", includeDeleted: true }).map((skill) => ({
      slug: skill.slug, revision: skill.currentRevisionId, pinned: skill.pinnedRevisionId,
      deleted: skill.deleted, visibility: skill.visibility, channelScope: skill.channelScope,
      updatedAt: skill.updatedAt,
    })),
  });
  const entries = channels.map(({ slug, meta }) => ({
    slug, channelId: meta.channelId, platform: meta.platform, workDir: meta.workDir,
    skills: meta.skills, skillTemplate: meta.skillTemplate, cleanMode: meta.cleanMode, memory: meta.memory,
  }));
  const signatures = new Map(entries.map((entry) => [entry.slug, digest({ shared, channel: entry })]));
  return { channels, organization, fingerprint: digest({ shared, channels: entries }), signatures };
}

// Resolving a profile walks the catalog and compares every pair of granted descriptions, and a
// pass asks for every conversation while most share the same grants: `resolved` lets one pass
// (or one compatibility check) resolve each distinct grant list once. Never keep it longer —
// the catalog can change between passes.
function selectionSignature(meta, organization, resolved = new Map()) {
  meta = workspaceSetup(meta);
  const requested = [...(organization.skills || []), ...channelSkillGrants(meta)];
  const key = JSON.stringify(requested);
  if (!resolved.has(key)) resolved.set(key, withDependencies(requested).names.sort());
  const grants = resolved.get(key);
  return JSON.stringify({ grants, platform: platformFolderName(meta.workspaceLink?.platform || meta.platform), memory: meta.memory !== false });
}

// The same rule applies at every run/save boundary, including after a rejected but persisted
// admin edit. A later foreground run must not silently overwrite the other conversation's tree.
export async function assertWorkspaceSkillsCompatible(slug, meta) {
  const { effectiveWorkDir } = await import("../folders.js");
  const cwd = effectiveWorkDir(slug, { ...meta, cleanMode: false });
  const organization = getOrgAccessGrants();
  const resolved = new Map();
  const signature = selectionSignature(meta, organization, resolved);
  for (const channel of await listChannels()) {
    if (!channel.meta || channel.meta.archived || channel.slug === slug) continue;
    if (effectiveWorkDir(channel.slug, { ...channel.meta, cleanMode: false }) !== cwd) continue;
    if (selectionSignature(channel.meta, organization, resolved) !== signature) {
      throw Object.assign(new Error("The linked working-folder setup could not be resolved. Open the source conversation in Settings and repair its folder assignment."), { code: "workspace_selection_conflict" });
    }
  }
}

// Folder work is synchronous underneath (realpath/stat, the SQLite reads); a pass over every
// channel must hand the event loop back between channels or Socket Mode misses its pings.
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// How many folders one pass provisions at a time. Each folder's work is mostly waiting on the
// filesystem, so a few in flight overlap those waits; more would only compete for the same disk.
const PASS_CONCURRENCY = 8;

// Provision one conversation's folder; the outcome is reported by syncPass in channel order.
async function syncOne(channel, { destinations, ensureChannelFolder, effectiveWorkDir }) {
  try {
    // Read again at the write boundary, so a queued UI save uses the committed record.
    const meta = await getChannelMeta(channel.slug);
    if (!meta || meta.archived) return { kind: "gone" };
    const cwd = effectiveWorkDir(channel.slug, { ...meta, cleanMode: false });
    if (destinations.get(cwd)?.size > 1) {
      throw new Error("The linked working-folder setup could not be synchronized. Check the source conversation in Settings.");
    }
    // The destination map above IS the shared-folder conflict check for this pass; re-running
    // the per-channel assertion inside ensureChannelFolder would scan every channel for every
    // channel (quadratic in the deployment size, all of it blocking filesystem work).
    const folder = await ensureChannelFolder(channel.slug, meta, { workspaceConflictsChecked: true });
    return { kind: "synced", missing: folder.skillSync?.missing || [] };
  } catch (error) {
    return { kind: "error", error };
  } finally {
    await yieldToEventLoop();
  }
}

async function syncPass({ channelSlugs = null, force = true, log = console.warn } = {}) {
  const state = await snapshot();
  if (!force && !channelSlugs && state.fingerprint === lastFingerprint) {
    return { ok: true, synced: [], skipped: [], failed: [], warnings: [], unchanged: true };
  }
  // folders → templates is an existing dependency; keep the return edge lazy.
  const { ensureChannelFolder, effectiveWorkDir } = await import("../folders.js");
  const selected = channelSlugs ? new Set(channelSlugs) : null;
  const destinations = new Map();
  const folderOf = new Map();
  const resolved = new Map();
  for (const channel of state.channels) {
    const cwd = effectiveWorkDir(channel.slug, { ...channel.meta, cleanMode: false });
    const signature = selectionSignature(channel.meta, state.organization, resolved);
    if (!destinations.has(cwd)) destinations.set(cwd, new Set());
    destinations.get(cwd).add(signature);
    folderOf.set(channel.slug, cwd);
  }
  const result = { ok: true, synced: [], skipped: [], failed: [], warnings: [], unchanged: false };
  // Conversations are provisioned a few at a time, but never two for the same folder at once (a
  // linked folder, a custom work folder used twice): each folder is one lane, worked through in
  // channel order. Outcomes are collected per channel and reported below in channel order, so the
  // result and the log read the same as a pass that went one by one. (The folder's own keyed lock
  // in ensureChannelFolder still covers a folder a re-read record moved to another lane.)
  const outcomes = new Map();
  const lanes = new Map();
  for (const channel of state.channels) {
    if (selected && !selected.has(channel.slug)) continue;
    if (!force && !selected && materialized.get(channel.slug) === state.signatures.get(channel.slug)) continue;
    const cwd = folderOf.get(channel.slug);
    if (!lanes.has(cwd)) lanes.set(cwd, []);
    lanes.get(cwd).push(channel);
  }
  const queue = [...lanes.values()];
  const context = { destinations, ensureChannelFolder, effectiveWorkDir };
  const worker = async () => {
    for (let lane = queue.shift(); lane; lane = queue.shift()) {
      for (const channel of lane) {
        const outcome = await syncOne(channel, context);
        // Recorded as each folder settles, as before: a folder written is a folder materialized.
        if (outcome.kind === "synced") materialized.set(channel.slug, state.signatures.get(channel.slug));
        else if (outcome.kind === "error") materialized.delete(channel.slug);
        outcomes.set(channel.slug, outcome);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PASS_CONCURRENCY, queue.length) }, worker));
  for (const channel of state.channels) {
    if (selected && !selected.has(channel.slug)) continue;
    const outcome = outcomes.get(channel.slug);
    if (!outcome) {
      result.skipped.push(channel.slug);
      continue;
    }
    if (outcome.kind === "synced") {
      if (outcome.missing.length) result.warnings.push({ slug: channel.slug, missing: outcome.missing });
      result.synced.push(channel.slug);
      continue;
    }
    if (outcome.kind !== "error") continue;
    const { error } = outcome;
    if (["channel_archived", "channel_membership_unverified"].includes(error?.code)) {
      // Verification can change without a catalog edit; retry this pass after readiness returns.
      result.deferred = true;
      continue;
    }
    result.ok = false;
    const failure = { slug: channel.slug, error: error?.message || String(error) };
    result.failed.push(failure);
    log(`[skills] workspace sync failed for ${failure.slug}: ${failure.error}`);
  }
  // Failed passes retry even without another catalog change. A targeted pass cannot certify
  // other folders against this fingerprint, and a concurrent change is caught next time.
  if (result.ok && !result.deferred && !selected) lastFingerprint = state.fingerprint;
  return result;
}

export function syncWorkspaceSkills(options = {}) {
  // Each pass is its own scope (skills/pass-scope.ts): what is the same for every folder — the
  // entitlements, the manual's sources and conditions — is computed once for THIS pass only.
  const run = pending.catch(() => {}).then(() => runInPass(() => syncPass(options)));
  pending = run;
  return run;
}

// What a successful membership verification owes the workspaces: a catch-up for the channels it
// RESTORED (the bot was re-invited while the gateway could not see it), and nothing else. The
// routine periodic pass finds nothing restored and must not touch a folder — forcing a full
// rebuild here every five minutes is what stalled a 140-channel deployment until Slack dropped it.
export function syncRestoredWorkspaces(result = {}) {
  const restored = Array.isArray(result?.restored) ? result.restored.filter(Boolean) : [];
  if (!restored.length) return Promise.resolve({ ok: true, synced: [], skipped: [], failed: [], warnings: [], unchanged: true });
  return syncWorkspaceSkills({ channelSlugs: restored });
}

export async function syncWorkspaceSkillsOrThrow(options = {}) {
  let result;
  try {
    result = await syncWorkspaceSkills(options);
  } catch (error) {
    result = { ok: false, synced: [], skipped: [], warnings: [], failed: [{ slug: "workspace catalog", error: error?.message || String(error) }] };
  }
  if (!result.ok) {
    const error = new Error(`Saved, but workspace skills could not be synchronized: ${result.failed.map((item) => `${item.slug}: ${item.error}`).join("; ")}`);
    Object.assign(error, { code: "workspace_sync_failed", status: 503, saved: true, workspaceSync: result });
    throw error;
  }
  return result;
}

// Independent of remote source polling: disabling Git sync must not disable local grant
// revocations. This checks catalog state, not filesystem drift; boot and every run repair drift.
export function startWorkspaceSkillSync({ intervalMs = 5000, log = console.warn } = {}) {
  let running = false;
  const runNow = async () => {
    if (running) return;
    running = true;
    try {
      return await syncWorkspaceSkills({ force: false, log });
    } catch (error) {
      log(`[skills] workspace reconciliation failed: ${error?.message || error}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(runNow, intervalMs);
  timer.unref?.();
  return { runNow, stop: () => clearInterval(timer) };
}
