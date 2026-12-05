import { assertValidEgressPrivateHosts } from "../../gateway/egress/private-hosts.js";
import { channelBudgetStatus } from "../../gateway/channel-budget.js";
import { requireEnterpriseFeature } from "../../ee/feature-entitlements.js";
import { assertApprovedEnginesUpdate, assertChannelEngineApproved, isChannelEngineApproved } from "../../gateway/channel-engines.js";
import { conversationEngine } from "../../gateway/effective-meta.js";
import { normalizeLicensePool } from "../../gateway/license-pool.js";
import { assertSpendingLimitUpdate } from "../../ee/channel-spending.js";
import { assertEngineSelectable } from "../../engines/selection.js";
import { assertNewMcpSelections } from "../../gateway/mcp-selection.js";
// Channel + DM admin routes: per-DM config, the channel list/members/meta, Make-toolbox and
// Drive-sync probes, the org-wide access/runtime resets, channel memory, and channel
// instructions (CLAUDE.md). Split from admin.js; mounted by createAdminRouter so every URL is
// unchanged.
import { Router } from "express";
import { getSkill, getTemplate } from "../../gateway/skills/catalog.js";
import { foreignPersonalSkillError, newForeignPersonalSkillGrants } from "../../gateway/access-grants.js";
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { allowedFsRoots, resolveWithinRoots } from "../security.js";
import { forbiddenWorkDirReason } from "../../gateway/workdir-boundary.js";
import { normalizeExtraFolders, validateExtraFolder } from "../../gateway/extra-folders.js";
// MEMORY.md and CLAUDE.md live INSIDE the channel's agent-writable working folder, so every read
// and write below is a symlink sink: a planted `CLAUDE.md -> ~/.channelgate/config/settings.json`
// would otherwise stream the gateway's secrets straight into an admin browser, and the save would
// write agent-chosen bytes over a host file. Same posture as every other managed path — operate on
// the NODE, never through it.
import { ensureRealDir, readNoFollow, writeNoFollow } from "../../gateway/safe-fs.js";
import { workspaceFolder } from "../../config/paths.js";
import {
  listChannels,
  getChannelsIndex,
  getChannelMeta,
  saveChannelMeta,
  patchChannelMeta,
  defaultChannelMeta,
  getUsers,
} from "../../config/store.js";
import { syncWorkspaceSkillsOrThrow } from "../../gateway/skills/workspace-sync.js";
import { channelGateRefusal } from "../../gateway/membership-refusal.ts";
import { ensureChannelFolder, assertChannelNotArchived, effectiveWorkDir, gatewayInstructionsBlock, splitGatewayBlock, channelSeed } from "../../gateway/folders.js";
import { workspaceConflictsBySlug } from "../../gateway/workspace-assignments.js";
import { listCustomMcps } from "../../gateway/custom-mcps.js";
import { removeChannelCustomMcp, saveChannelCustomMcp } from "../../gateway/custom-mcp-store.js";
import { listEmailAccounts } from "../../gateway/email-accounts.js";
import { removeChannelEmailAccount, saveChannelEmailAccount } from "../../gateway/email-account-store.js";
import { memoryEnabled, countMemoryFacts, MEM_FILE, MEM_DIR } from "../../gateway/channel-memory.js";
import {
  ENGINES,
  CHANNEL_ACCESS_MODES,
  getDefaultChannelAccess,
  getEngine,
} from "../../config/settings.js";
import { testChannelSync, syncChannelNow, driveSyncStatus } from "../../gateway/drivesync.js";
import { PROFILE_FLAGS, BASE_MODE_FLAGS, modeSettingsPatch } from "../../gateway/modes.js";
import { restrictedAccessAllowedUsers } from "../../slack/access-settings.js";
// Two forms on purpose. normalizeStoredDomains is TOLERANT and belongs on the read/spawn path (a
// hand-edited config must degrade to "no extras", never break run startup). An admin SAVE is the
// opposite: silently dropping the whole list because one entry has a typo destroyed every
// previously approved domain with an "ok". Writes use the strict form and 400 instead.
import { effectiveMeta } from "../../gateway/run.js";
import { logEvent } from "../../util/logger.js";
import {
  listMakeToolboxTools,
  resolveMakeToolboxUpdate,
} from "../../gateway/make-toolbox.js";
import { withChannelMembershipLock } from "../../slack/members.js";
// The live people of a conversation, on every chat system, through its connector (the named-members
// picker and its validation). Never the organization-wide user list.
import { conversationGuestIds, conversationMemberRoster } from "../../platforms/member-roster.ts";
import { liveConnector } from "../../platforms/live.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformLabel } from "../../platforms/registry.js";
import { invalidModelOrEffort, sanitizeMcps, sanitizeCodexMcps } from "./helpers.js";
import { channelCodexHome } from "../../gateway/channel-codex-auth.js";
import { engineLabel, modelBelongsToEngine } from "../../engines/registry.js";
// Per-channel environment secrets. WRITE-ONLY: listChannelEnv is the only shape that may leave the
// process, and there is deliberately no reveal route (see config/channel-env.js and web/secrets.js).
import { listChannelEnv, normalizeEnvName, parseExposureChange, patchChannelEnv, patchEnvEntry, swapRuleFieldsFrom } from "../../config/channel-env.js";
// Per-channel POLICY changes (Allow-network, Full access, work folder, access lists, engine…) are
// audited by diffing the record that was replaced against the one now stored — see config/channel-audit.js.
import { ADMIN_UI_ACTOR } from "../../config/channel-audit.js";
import { CHANNEL_SETTINGS_FIELDS, LEGACY_MANAGE_ACCESS, maskedSecretFields, omittedListingFields, projectedListingFields } from "../../config/channel-settings.ts";
import { commitChannelSettingsChange } from "../../config/channel-settings-service.ts";
// Retired integrations' fields (config/dead-fields.js). Nothing reads them, so nothing masks them
// — which is precisely why they must not ride out on a spread of the whole record.
import { stripDeadFields } from "../../config/dead-fields.js";
import { cliEnvKeys, cliIntegrationIds } from "../../config/cli-catalog.js";
import { assertValidEgressRawHosts } from "../../gateway/egress/catalog-rules.js";
import { getChannelVpnStatus, setChannelVpnEnabled } from "../../gateway/channel-vpn-control.js";
import { clearThreadRuntimeOverrides } from "../../gateway/thread-engine.js";
import { isAuthenticated } from "../auth.js";
import { loadComposioInventory } from "../../gateway/composio-inventory.js";

const WEB_ADMIN_ACTOR = "admin UI";

// Strip stored secrets from a channel meta before it leaves the API, keeping has*/last4 for
// display. THE one masker: every channel read goes through it — the channel list, the DM list and
// the save response alike — because each hand-rolled copy of this shape was a separate place to
// forget a field, and forgetting one is a cleartext disclosure. A PUT that changes something
// unrelated would otherwise echo back every preserved token, which is the same disclosure by
// another route.
//
// The `...meta` spread is what makes that dangerous: it carries EVERY stored key, including ones
// no code reads any more. So the dead fields are dropped here too (config/dead-fields.js) — a
// retired integration's token must not survive as a listing field nobody thought to mask.
// The flat email-account form fields a PUT body may carry (gateway/email-accounts.js validates).
export const EMAIL_ACCOUNT_BODY_FIELDS = Object.freeze(["address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "imapSecurity", "smtpHost", "smtpPort", "smtpUser", "smtpPassword", "smtpSecurity"]);
// A model rides beside the license it was picked for. A NEW model the conversation's resulting
// license cannot serve is refused; a stored one left behind by a license change in the same
// request is dropped — a run would ignore it, and every picker would keep showing a stale value.
function reconcileModelWithEngine(next, current, body) {
  const runs = effectiveMeta(next).engine || getEngine();
  if (!next.model || !ENGINES.includes(runs) || modelBelongsToEngine(next.model, runs)) return;
  if (typeof body.model === "string" && body.model.trim() !== (current.model || "")) {
    throw Object.assign(new Error(`model "${next.model}" is not a ${engineLabel(runs)} model`), { status: 400, statusCode: 400 });
  }
  if ((next.engine || "") !== (current.engine || "")) next.model = "";
}

export function emailAccountBody(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const out = { name: req.params.name };
  for (const field of EMAIL_ACCOUNT_BODY_FIELDS) if (typeof body[field] === "string") out[field] = body[field];
  if (typeof body.sendEnabled === "boolean") out.sendEnabled = body.sendEnabled;
  return out;
}

// WHAT is blanked is the field table's `listing` flag (config/channel-settings.ts), not a list
// kept here: a field flagged "masked" there gets has*/last4 with no edit to this file, and one
// flagged "projected" with no projection below is blanked rather than spread.
export function maskChannelMeta(meta = {}, fields = CHANNEL_SETTINGS_FIELDS) {
  return {
    ...stripDeadFields(meta),
    // `...meta` would otherwise spread the env bag — VALUES included — into every save response.
    ...omittedListingFields(fields),
    envVars: listChannelEnv(meta),
    codexAuthHome: channelCodexHome(meta.channelId),
    ...maskedSecretFields(meta, fields),
    ...projectedListingFields(meta, {
      // Name, server name, URL and last4 only — the token is write-only (gateway/custom-mcps.js).
      customMcps: (value) => listCustomMcps(value, "channel"),
      // Servers, users and "has password" only — passwords are write-only (gateway/email-accounts.js).
      emailAccounts: (value) => listEmailAccounts(value, "channel"),
    }, fields),
  };
}

export function createChannelsRouter({
  testMakeToolbox = listMakeToolboxTools,
  getVpnStatus = getChannelVpnStatus,
  setVpnEnabled = setChannelVpnEnabled,
  composioInventory = loadComposioInventory,
} = {}) {
  const router = Router();
  // Archived conversations remain inspectable, but no admin write may provision or edit their files.
  router.use("/channels/:channelId", async (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    try {
      const entry = (await getChannelsIndex())[req.params.channelId];
      if (entry) await assertChannelNotArchived(entry.slug);
      next();
    } catch (error) {
      const refusal = channelGateRefusal(error);
      if (refusal) return res.status(refusal.status).json({ error: refusal.error, code: refusal.code });
      next(error);
    }
  });

  const registeredChannel = async (req, res) => {
    const entry = (await getChannelsIndex())[req.params.channelId];
    if (!entry) res.status(404).json({ error: "unknown channel" });
    return entry;
  };

  router.get("/channels/:channelId/budget", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const entry = await registeredChannel(req, res);
      if (!entry) return;
      res.json(channelBudgetStatus(req.params.channelId, await getChannelMeta(entry.slug)));
    } catch (error) { next(error); }
  });

  // Resolve only this conversation's shared identity; personal accounts stay on user pages.
  router.get("/channels/:channelId/composio-connections", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const entry = await registeredChannel(req, res);
      if (!entry) return;
      const meta = await getChannelMeta(entry.slug);
      const record = { ...entry, ...meta, isDM: Boolean(entry.isDM || meta?.isDM || entry.type === "im" || meta?.type === "im") };
      res.json(await composioInventory({ kind: "channel", id: req.params.channelId, record }));
    } catch (error) { next(error); }
  });

  // The enclosing admin stack authenticates these routes. No profile, command, path or
  // service metadata is accepted from the browser: only this registered conversation's switch.
  router.get("/channels/:channelId/vpn", async (req, res, next) => {
    try {
      res.json(await getVpnStatus(req.params.channelId));
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      next(error);
    }
  });
  router.put("/channels/:channelId/vpn", async (req, res, next) => {
    const body = req.body;
    if (!body || typeof body.enabled !== "boolean" || Object.keys(body).some((key) => key !== "enabled")) {
      return res.status(400).json({ error: "Send only enabled: true or false." });
    }
    try {
      res.json(await setVpnEnabled(req.params.channelId, body.enabled, {
        actor: ADMIN_UI_ACTOR,
        source: "admin_ui",
        authorize: async () => isAuthenticated(req),
      }));
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      next(error);
    }
  });

  // The conversation's chat system is decided by its id (ids.js), and the live connector of that
  // system answers (src/platforms/member-roster.ts): a disconnected system is a 503, a refused read
  // a 502 naming that system's remedy — never another system's error or an org-wide fallback.
  const rosterScope = (channelId) => {
    const platform = platformOfConversation(channelId);
    return { platform, connector: liveConnector(platform) };
  };
  const currentChannelRoster = (channelId) => conversationMemberRoster(channelId, rosterScope(channelId));
  const validatedChannelGuests = (channelId, requestedIds) => conversationGuestIds(channelId, requestedIds, rosterScope(channelId));

  // ── DMs (org templates + per-DM config) ─────────────────────────────────────
  function resolveDmUserId(slug, users) {
    const s = (slug || "").replace(/^dm-/, "");
    for (const k of Object.keys(users)) if (k.toLowerCase() === s) return k;
    return "";
  }

  router.get("/dms", async (_req, res, next) => {
    try {
      const users = await getUsers();
      const allChannels = await listChannels();
      const conflicts = workspaceConflictsBySlug(allChannels);
      const dms = allChannels
        .filter((c) => c.isDM)
        .map((c) => {
          const meta = c.meta || {};
          const uid = meta.dmUserId || resolveDmUserId(c.slug, users);
          return {
            channelId: c.channelId,
            slug: c.slug,
            platform: c.platform || meta.platform,
            dmUserId: uid,
            userName: users[uid]?.name || uid || c.slug,
            template: meta.template || "user",
            workDirConflict: conflicts.get(c.slug) || null,
            // A DM is a channel too, so it gets the SAME masker — the copy that used to live here
            // masked Composio but not the Make toolbox key or a dead field.
            meta: maskChannelMeta(meta),
          };
        });
      res.json({ dms });
    } catch (e) {
      next(e);
    }
  });

  router.put("/dms/:channelId", async (req, res, next) => {
    try {
      const index = await getChannelsIndex();
      const entry = index[req.params.channelId];
      if (!entry) return res.status(404).json({ error: "unknown DM" });
      const current = (await getChannelMeta(entry.slug)) ?? defaultChannelMeta({ channelId: req.params.channelId, name: entry.name, type: entry.type, isDM: true });
      const body = req.body ?? {};
      const badModel = invalidModelOrEffort(body);
      if (badModel) return res.status(400).json({ error: badModel });
      if (body.engine && body.engine !== current.engine) {
        try { await assertEngineSelectable(body.engine, { channelId: req.params.channelId, meta: current }); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      if (Array.isArray(body.allowedMcps)) {
        try { await assertNewMcpSelections("claude", sanitizeMcps(body.allowedMcps), current.allowedMcps); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      let next_ = { ...current };
      if (Object.hasOwn(body, "monthlySpendingLimitUSD")) next_.monthlySpendingLimitUSD = body.monthlySpendingLimitUSD;
      if (Object.hasOwn(body, "approvedEngines")) next_.approvedEngines = assertApprovedEnginesUpdate(current, body.approvedEngines);
      if (["user", "admin", "custom"].includes(body.template)) next_.template = body.template;
      if (Array.isArray(body.skills)) {
        const foreign = newForeignPersonalSkillGrants(body.skills, current.skills, { lookupSkill: getSkill });
        if (foreign.length) return res.status(400).json({ error: foreignPersonalSkillError(foreign, { tier: "shared" }) });
        next_.skills = body.skills;
      }
      if (typeof body.skillTemplate === "string") {
        const key = body.skillTemplate.trim();
        if (key && key !== current.skillTemplate) requireEnterpriseFeature("skillTemplates");
        if (key && !getTemplate(key)) return res.status(400).json({ error: `unknown skill template "${key}"` });
        next_.skillTemplate = key ? getTemplate(key).slug : "";
      }
      if (Array.isArray(body.allowedMcps)) next_.allowedMcps = sanitizeMcps(body.allowedMcps);
      if (Array.isArray(body.allowedCodexMcps)) next_.allowedCodexMcps = sanitizeCodexMcps(body.allowedCodexMcps);
      if (Array.isArray(body.allowedChannelCodexMcps)) next_.allowedChannelCodexMcps = sanitizeCodexMcps(body.allowedChannelCodexMcps);
      if (typeof body.model === "string") next_.model = body.model.trim();
      if (typeof body.effort === "string") next_.effort = body.effort.trim();
      if (typeof body.adminMode === "boolean") next_.adminMode = body.adminMode;
      if (typeof body.allowBash === "boolean") next_.allowBash = body.allowBash;
      if (typeof body.allowNetwork === "boolean") next_.allowNetwork = body.allowNetwork;
      if (typeof body.autoMode === "boolean") next_.autoMode = body.autoMode;
      if (typeof body.cleanMode === "boolean") next_.cleanMode = body.cleanMode;
      if (typeof body.skillRuntimeSwap === "boolean") next_.skillRuntimeSwap = body.skillRuntimeSwap;
      if (typeof body.engine === "string" && (body.engine === "" || ENGINES.includes(body.engine))) next_.engine = body.engine;
      // A pool is chosen WITH its license: sent → validated beside it; a new license with no pool
      // sent → the old license's pool does not carry over.
      if (Object.hasOwn(body, "licensePool")) next_.licensePool = normalizeLicensePool(body.licensePool, next_.engine);
      else if ((next_.engine || "") !== (current.engine || "")) next_.licensePool = "";
      reconcileModelWithEngine(next_, current, body);
      // The legacy channel Codex account is retired: a channel's own account is an engine license
      // limited to the channel (Settings → Licenses). A save may only leave it, never enter it.
      if (body.codexAuthSource === "gateway") next_.codexAuthSource = "gateway";
      if (typeof body.composioToken === "string" && body.composioToken) next_.composioToken = body.composioToken.trim();
      if (body.clearComposioToken === true) next_.composioToken = "";
      // A license NAMED for this conversation is checked by name: the projection below drops one
      // that is limited to another conversation (it reads as "no default here"), which must not
      // turn a refused pick into a silent save.
      if (Object.hasOwn(body, "engine") && next_.engine) assertChannelEngineApproved(next_, next_.engine);
      if (Object.hasOwn(body, "approvedEngines") || Object.hasOwn(body, "engine") || Object.hasOwn(body, "codexAuthSource")) {
        assertChannelEngineApproved(next_, effectiveMeta(next_).engine || getEngine());
      }
      // The audited write (config/channel-settings-service.ts). The record it replaces is the one
      // stored at the write, or the one read above when the conversation has none yet.
      let live = null;
      const prepared = next_;
      const committed = await commitChannelSettingsChange({
        channelId: req.params.channelId, slug: entry.slug, actor: ADMIN_UI_ACTOR,
        admit: (stored) => { live = stored; return stored || current; },
        patch: () => ({ ...prepared, monthlySpendingLimitUSD: Object.hasOwn(body, "monthlySpendingLimitUSD") ? body.monthlySpendingLimitUSD : live?.monthlySpendingLimitUSD ?? null }),
      });
      next_ = committed.settings;
      await ensureChannelFolder(entry.slug, effectiveMeta(next_)); // re-provision with effective config
      // Same posture change, same audit row as a channel: a DM's template/admin-mode/network flags
      // decide what its runs can reach. Nothing is written when only unaudited fields moved.
      await committed.audit();
      res.json({ ok: true });
    } catch (e) {
      if (e.statusCode) return res.status(e.statusCode).json({ error: e.message });
      next(e);
    }
  });

  // ── Channels ────────────────────────────────────────────────────────────────
  router.get("/channels", async (_req, res, next) => {
    try {
      const allChannels = await listChannels();
      const conflicts = workspaceConflictsBySlug(allChannels);
      // DMs aren't shown here — a DM has no per-channel settings (access is governed by the
      // user's approval in the Users tab, not allowedUsers/MCPs/skills).
      const channels = allChannels.filter((c) => !c.isDM && c.type !== "im");
      // Per-channel Composio / Make toolbox secrets are NOT returned — only has*/last4
      // for display. The UI fetches a value on demand via POST /secrets/reveal, which re-prompts
      // for the admin password. Only overwritten on save when a non-empty value is sent.
      for (const ch of channels) {
        ch.workDirConflict = conflicts.get(ch.slug) || null;
        // The chat system's name, so the page can say whose members it is loading.
        ch.platformLabel = platformLabel(platformOfConversation(ch.channelId));
        if (!ch.meta) continue;
        ch.meta = maskChannelMeta(ch.meta);
      }
      res.json({ channels });
    } catch (e) {
      next(e);
    }
  });

  router.get("/channels/:channelId/members", async (req, res, next) => {
    try {
      const index = await getChannelsIndex();
      const entry = index[req.params.channelId];
      if (!entry || entry.isDM || entry.type === "im") {
        return res.status(404).json({ error: "unknown channel" });
      }
      const [roster, users] = await Promise.all([currentChannelRoster(req.params.channelId), getUsers()]);
      // A row that is not selectable (a Google Group, a member the gateway cannot match yet) never
      // carries approval flags: its id is not a gateway identity.
      const known = (member) => member.selectable !== false ? users[member.id] : null;
      res.json({
        platform: roster.platform,
        platformLabel: roster.platformLabel,
        complete: roster.complete,
        notes: roster.notes,
        members: roster.members.map((member) => ({
          ...member,
          approved: Boolean(known(member)?.approved || known(member)?.isAdmin),
          admin: Boolean(known(member)?.isAdmin),
        })),
      });
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      next(error);
    }
  });

  router.put("/channels/:channelId/meta", async (req, res, next) => {
    try {
      const { channelId } = req.params;
      const index = await getChannelsIndex();
      const entry = index[channelId];
      if (!entry) return res.status(404).json({ error: "unknown channel" });

      const body = req.body ?? {};
      const badModel = invalidModelOrEffort(body);
      if (badModel) return res.status(400).json({ error: badModel });
      // A channel is a shared tier: it may not newly grant anybody's personal skill.
      if (Array.isArray(body.skills)) {
        const foreign = newForeignPersonalSkillGrants(body.skills, (await getChannelMeta(entry.slug))?.skills, { lookupSkill: getSkill });
        if (foreign.length) return res.status(400).json({ error: foreignPersonalSkillError(foreign, { tier: "shared" }) });
      }
      if (body.engine) {
        const current = await getChannelMeta(entry.slug);
        if (body.engine !== current?.engine) {
          try { await assertEngineSelectable(body.engine, { channelId: req.params.channelId, meta: current }); }
          catch (error) { return res.status(400).json({ error: error.message }); }
        }
      }
      if (Array.isArray(body.allowedMcps)) {
        const current = await getChannelMeta(entry.slug);
        try { await assertNewMcpSelections("claude", sanitizeMcps(body.allowedMcps), current?.allowedMcps); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      // Custom working folder: Claude gets sandboxed to (and admin-mode runs execute in) this
      // path, so it must not be steerable to arbitrary host locations — require an existing
      // directory that realpath-resolves inside the allowlisted root (see /fs/list). Blank
      // clears back to the default workspace folder. Validated HERE (async realpath/stat) because
      // the atomic patch callback below runs synchronously inside the store transaction.
      let workDirPatch; // undefined = leave unchanged
      if (typeof body.workDir === "string") {
        const wanted = body.workDir.trim();
        // The UI round-trips the stored workDir on every save, so only validate a value that
        // actually CHANGED — otherwise a pre-existing (grandfathered) out-of-root workDir would
        // 400 every unrelated save. Unchanged → leave workDirPatch undefined (keep stored value);
        // read-time containment in effectiveWorkDir still refuses an escaping stored dir at run time.
        const cur = await getChannelMeta(entry.slug);
        if (wanted === String(cur?.workDir || "").trim()) {
          // unchanged — no validation, no patch
        } else if (!wanted) {
          workDirPatch = "";
        } else {
          const roots = allowedFsRoots();
          // The folder picker returns a server-validated REAL path. If that folder's name carries
          // trailing/leading whitespace (a stray space, NBSP, tab, …), the trimmed value points at
          // a non-existent sibling and the save 400s even though Browse just accepted it. So try the
          // trimmed value first (normalizes accidentally-typed surrounding spaces), then fall back to
          // the raw value before rejecting. resolveWithinRoot still enforces containment either way.
          const real = resolveWithinRoots(wanted, roots) || resolveWithinRoots(body.workDir, roots);
          if (!real || !(await stat(real)).isDirectory())
            return res.status(400).json({ error: `workDir must be an existing directory under ${roots.join(" or ")}` });
          // Inside the root is not enough: the daemon's own trees and other conversations' folders
          // are refused regardless (src/gateway/workdir-boundary.js) — the folder is mounted
          // read-write into the channel's container.
          const forbidden = forbiddenWorkDirReason(real, { slug: entry.slug, allowSharedFolder: true });
          if (forbidden) return res.status(400).json({ error: `workDir refused: ${real} is ${forbidden}. Choose a project directory instead.` });
          workDirPatch = real;
        }
      }
      // Additional folders (src/gateway/extra-folders.js): mounted beside the work folder, so each
      // entry passes the work folder's own checks plus the no-overlap rule — against the work
      // folder THIS save ends up with. Unchanged lists are not re-validated (same grandfathering
      // as workDir); the runtime resolver re-checks every stored entry at every spawn anyway.
      let extraFoldersPatch; // undefined = leave unchanged
      if (Array.isArray(body.extraFolders)) {
        const cur = await getChannelMeta(entry.slug);
        const wanted = normalizeExtraFolders(body.extraFolders);
        const stored = normalizeExtraFolders(cur?.extraFolders);
        if (JSON.stringify(wanted) !== JSON.stringify(stored)) {
          const workDirForCheck = workDirPatch !== undefined
            ? (workDirPatch || effectiveWorkDir(entry.slug, { ...(cur || {}), workDir: "", cleanMode: false }))
            : effectiveWorkDir(entry.slug, { ...(cur || {}), cleanMode: false });
          const accepted = [];
          for (const item of wanted) {
            const checked = validateExtraFolder(item.path, { slug: entry.slug, workDir: workDirForCheck, others: accepted });
            if (checked.error) return res.status(400).json({ error: `extraFolders refused: ${checked.error}` });
            accepted.push({ path: checked.path, mode: item.mode });
          }
          extraFoldersPatch = accepted;
        }
      }
      // Validated HERE for the same reason as workDir: the merge callback below runs synchronously
      // inside the store transaction and cannot answer the request. A malformed entry rejects the
      // whole save (400) instead of quietly wiping the channel's approved egress list.
      let egressRawHostsPatch;
      if (body.egressRawHosts !== undefined) {
        try {
          egressRawHostsPatch = assertValidEgressRawHosts(body.egressRawHosts);
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
      }
      let egressPrivateHostsPatch;
      if (body.egressPrivateHosts !== undefined) {
        try {
          egressPrivateHostsPatch = assertValidEgressPrivateHosts(body.egressPrivateHosts);
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
      }
      // Atomic read-modify-write: the merge callback runs inside the store's BEGIN IMMEDIATE
      // transaction, so a concurrent writer (Slack /mode, an MCP channel-admin tool) can't be
      // clobbered by this save reading stale meta.
      // The record this save replaces is captured INSIDE the store transaction by the audited
      // write (config/channel-settings-service.ts), so the audit diff compares against what was
      // actually overwritten, not against a stale pre-lock read.
      const commitMeta = async () => {
        let allowedUsersPatch;
        if (Array.isArray(body.allowedUsers)) {
          allowedUsersPatch = await validatedChannelGuests(channelId, body.allowedUsers);
        }
        // Read before the transaction (the callback below is synchronous): narrowing the use policy
        // evicts the approved members seeded into allowedUsers under "approved", exactly as the
        // Slack Access control does (src/slack/access-settings.js restrictedAccessAllowedUsers).
        const users = CHANNEL_ACCESS_MODES.includes(body.access) && body.access !== "approved" ? await getUsers() : null;
        const admit = (existing) => existing ?? defaultChannelMeta({ channelId, name: entry.name, type: entry.type, isDM: entry.isDM });
        return commitChannelSettingsChange({ channelId, slug: entry.slug, actor: ADMIN_UI_ACTOR, admit, patch: (current) => {
          const spendingPatch = Object.hasOwn(body, "monthlySpendingLimitUSD")
            ? { monthlySpendingLimitUSD: assertSpendingLimitUpdate(current, body.monthlySpendingLimitUSD) } : {};
          const out = {
            ...current,
            ...spendingPatch,
            // Access model: who can USE (access) and who can MANAGE (manageAccess + managers[]).
            access: CHANNEL_ACCESS_MODES.includes(body.access) ? body.access : current.access ?? "approved",
            manageAccess: ["admins", "members", "custom"].includes(body.manageAccess) ? body.manageAccess : current.manageAccess ?? LEGACY_MANAGE_ACCESS,
            managers: Array.isArray(body.managers) ? body.managers.map(String) : current.managers ?? [],
            allowedUsers: allowedUsersPatch ?? current.allowedUsers,
            allowedMcps: Array.isArray(body.allowedMcps) ? sanitizeMcps(body.allowedMcps) : current.allowedMcps,
            allowedCodexMcps: Array.isArray(body.allowedCodexMcps) ? sanitizeCodexMcps(body.allowedCodexMcps) : current.allowedCodexMcps ?? [],
            allowedChannelCodexMcps: Array.isArray(body.allowedChannelCodexMcps) ? sanitizeCodexMcps(body.allowedChannelCodexMcps) : current.allowedChannelCodexMcps ?? [],
            skills: Array.isArray(body.skills) ? body.skills : current.skills,
            skillTemplate: typeof body.skillTemplate === "string" ? (body.skillTemplate.trim() ? getTemplate(body.skillTemplate.trim())?.slug ?? "__unknown__" : "") : (current.skillTemplate || ""),
            adminMode: typeof body.adminMode === "boolean" ? body.adminMode : current.adminMode,
            allowBash: typeof body.allowBash === "boolean" ? body.allowBash : current.allowBash,
            allowNetwork: typeof body.allowNetwork === "boolean" ? body.allowNetwork : current.allowNetwork,
            autoMode: typeof body.autoMode === "boolean" ? body.autoMode : current.autoMode,
            cleanMode: typeof body.cleanMode === "boolean" ? body.cleanMode : current.cleanMode,
            skillRuntimeSwap: typeof body.skillRuntimeSwap === "boolean" ? body.skillRuntimeSwap : Boolean(current.skillRuntimeSwap),
            memory: typeof body.memory === "boolean" ? body.memory : current.memory,
            engine: typeof body.engine === "string" && (body.engine === "" || ENGINES.includes(body.engine)) ? body.engine : current.engine,
            codexAuthSource: body.codexAuthSource === "gateway" ? "gateway" : current.codexAuthSource || "gateway",
            approvedTools: Array.isArray(body.approvedTools) ? body.approvedTools.map(String) : current.approvedTools,
            workDir: workDirPatch !== undefined ? workDirPatch : current.workDir,
            extraFolders: extraFoldersPatch !== undefined ? extraFoldersPatch : normalizeExtraFolders(current.extraFolders),
            // Google Drive sync folder link — a plain string (no filesystem validation like workDir);
            // an empty string turns the sync off. The scheduled bisync engine consumes it later.
            syncDriveFolder: typeof body.syncDriveFolder === "string" ? body.syncDriveFolder.trim() : current.syncDriveFolder,
            model: typeof body.model === "string" ? body.model.trim() : current.model,
            effort: typeof body.effort === "string" ? body.effort.trim() : current.effort,
          };
          if (Object.hasOwn(body, "approvedEngines")) out.approvedEngines = assertApprovedEnginesUpdate(current, body.approvedEngines);
          // A license named for this conversation is checked by name (see the DM route above).
          if (Object.hasOwn(body, "engine") && out.engine) assertChannelEngineApproved(out, out.engine);
          if (Object.hasOwn(body, "approvedEngines") || Object.hasOwn(body, "engine") || Object.hasOwn(body, "codexAuthSource")) {
            assertChannelEngineApproved(out, effectiveMeta(out).engine || getEngine());
          }
          // A pool is chosen WITH its license (see the DM route above).
          if (Object.hasOwn(body, "licensePool")) out.licensePool = normalizeLicensePool(body.licensePool, out.engine);
          else if ((out.engine || "") !== (current.engine || "")) out.licensePool = "";
          reconcileModelWithEngine(out, current, body);
          // Egress escapes (src/gateway/egress/): raw sockets on the open bridge beside the proxy,
          // and the hosts whose SSH/Postgres ports get a raw tunnel through it. Admin API only, and
          // written only when sent, so an unrelated save records no change to them.
          if (typeof body.rawNetwork === "boolean") out.rawNetwork = body.rawNetwork;
          if (egressRawHostsPatch !== undefined) out.egressRawHosts = egressRawHostsPatch;
          if (egressPrivateHostsPatch !== undefined) out.egressPrivateHosts = egressPrivateHostsPatch;
          // Capability profile: a preset expands to (and OVERRIDES) the four capability flags, so the
          // preset is authoritative even if a stale checkbox was also sent. "custom" keeps whatever
          // flags were set above (the individual toggles). An unknown/absent profile leaves things as-is.
          if (typeof body.profile === "string") {
            if (BASE_MODE_FLAGS[body.profile]) {
              Object.assign(out, modeSettingsPatch(current, { mode: body.profile, autoMode: body.autoMode, cleanMode: body.cleanMode }, { isAdminUser: true }));
            } else if (PROFILE_FLAGS[body.profile]) {
              out.profile = body.profile;
              Object.assign(out, PROFILE_FLAGS[body.profile]);
            } else if (body.profile === "custom") {
              out.profile = "custom";
            }
          }
          // Composio token is write-only: overwrite only when a non-empty value is sent; an explicit
          // clear flag empties it.
          if (typeof body.composioToken === "string" && body.composioToken.length > 0) out.composioToken = body.composioToken.trim();
          if (body.clearComposioToken === true) out.composioToken = "";
          // Owner labels (who the shared channel token authenticates as). Not secret — plain strings
          // that always round-trip; an empty string clears the label.
          if (typeof body.composioTokenLabel === "string") out.composioTokenLabel = body.composioTokenLabel.trim();
          Object.assign(out, resolveMakeToolboxUpdate(current, body));
          if (out.skillTemplate && out.skillTemplate !== current.skillTemplate) requireEnterpriseFeature("skillTemplates");
          if (out.syncDriveFolder && out.syncDriveFolder !== current.syncDriveFolder) requireEnterpriseFeature("driveSync");
          if (out.skillTemplate === "__unknown__") throw Object.assign(new Error(`unknown skill template "${String(body.skillTemplate).trim()}"`), { statusCode: 400 });
          if (users) {
            const narrowed = restrictedAccessAllowedUsers(current, out, users);
            if (narrowed) out.allowedUsers = narrowed.allowedUsers;
          }
          return out;
        } });
      };
      const committed = Array.isArray(body.allowedUsers)
        ? await withChannelMembershipLock(channelId, commitMeta)
        : await commitMeta();
      const next_ = committed.settings;
      const workspaceSync = await syncWorkspaceSkillsOrThrow({ channelSlugs: [entry.slug] });
      // One row per save, listing ONLY the policy keys that moved (and never a token or an env
      // value — see the allowlist in config/channel-audit.js). A save that changes nothing on that
      // list — a memory toggle, a token rotation, a re-submitted form — writes no event at all.
      await committed.audit();
      res.json({ ok: true, meta: maskChannelMeta(next_), workspaceSync });
    } catch (e) {
      if (e?.code === "workspace_sync_failed") return res.status(503).json({ error: e.message, code: e.code, saved: true, workspaceSync: e.workspaceSync });
      if (e.statusCode) return res.status(e.statusCode).json({ error: e.message });
      if (/^Make toolbox /i.test(String(e?.message || "")))
        return res.status(400).json({ error: String(e.message) });
      next(e);
    }
  });

  // Read-only Make MCP toolbox probe. It initializes the remote MCP and calls tools/list only;
  // unsaved fields let an admin verify a toolbox before committing it to this channel.
  router.post("/channels/:channelId/make-toolbox-test", async (req, res, next) => {
    try {
      const { channelId } = req.params;
      const index = await getChannelsIndex();
      const entry = index[channelId];
      if (!entry) return res.status(404).json({ error: "unknown channel" });
      const current = (await getChannelMeta(entry.slug)) ?? {};
      let pair;
      try {
        pair = resolveMakeToolboxUpdate(current, req.body ?? {});
        if (!pair.makeToolboxUrl || !pair.makeToolboxKey)
          return res.status(400).json({ error: "Make toolbox URL and key are both required" });
      } catch (error) {
        return res.status(400).json({ error: String(error?.message || "Invalid Make toolbox configuration") });
      }
      try {
        const result = await testMakeToolbox({
          url: pair.makeToolboxUrl,
          key: pair.makeToolboxKey,
          timeoutMs: 10_000,
        });
        res.json({ ok: true, count: result.count, tools: result.tools });
      } catch {
        res.status(400).json({ error: "Could not connect to the Make toolbox" });
      }
    } catch (e) {
      next(e);
    }
  });

  // Test the Google Drive sync connection for one channel: does the service account authenticate
  // and can it see the configured folder? Read-only (rclone lsf); accepts an unsaved link in the
  // body so the admin can validate before saving. Returns { ok, output } — never a run.
  router.post("/channels/:channelId/sync-test", async (req, res, next) => {
    try {
      const { channelId } = req.params;
      const index = await getChannelsIndex();
      const entry = index[channelId];
      if (!entry) return res.status(404).json({ error: "unknown channel" });
      const body = req.body ?? {};
      const link = typeof body.syncDriveFolder === "string" && body.syncDriveFolder.trim()
        ? body.syncDriveFolder
        : (await getChannelMeta(entry.slug))?.syncDriveFolder || "";
      const result = await testChannelSync({ syncDriveFolder: link });
      res.json(result);
    } catch (e) {
      next(e);
    }
  });

  // Run this channel's SAVED Drive link's bisync pass now, outside the schedule. Returns at once
  // ({ ok, started, busy, error, status }); the pass keeps running in the daemon — poll sync-status.
  // `{ resync: true }` is the admin's recovery of a wedged sync: a full --resync that merges both
  // sides (files deleted on only one side since the last good pass can come back).
  router.post("/channels/:channelId/sync-now", async (req, res, next) => {
    try {
      const entry = (await getChannelsIndex())[req.params.channelId];
      if (!entry) return res.status(404).json({ error: "unknown channel" });
      const resync = req.body?.resync === true;
      const result = await syncChannelNow(entry.slug, { trigger: "admin-ui", resync });
      if (result.started) await logEvent("drivesync_manual", { slug: entry.slug, channel: req.params.channelId, scope: "channel", source: "admin-ui", ...(resync ? { resync: true } : {}) });
      res.json(result);
    } catch (e) {
      next(e);
    }
  });

  router.get("/channels/:channelId/sync-status", async (req, res, next) => {
    try {
      const entry = (await getChannelsIndex())[req.params.channelId];
      if (!entry) return res.status(404).json({ error: "unknown channel" });
      const meta = await getChannelMeta(entry.slug);
      res.json(driveSyncStatus(meta?.workspaceLink?.slug || entry.slug));
    } catch (e) {
      next(e);
    }
  });

  // Reset every channel's ACCESS to the org defaults: who-can-use → the org default access policy,
  // who-can-manage → org admins only, custom manager + named-member lists cleared. Capability profile,
  // skills, connectors and tokens are deliberately left untouched (this is an access reset only).
  // Destructive → the UI confirms first; audit-logged. DMs are skipped (governed by user approval).
  router.post("/channels/reset-access", async (_req, res, next) => {
    try {
      const orgDefault = getDefaultChannelAccess();
      const channels = (await listChannels()).filter((c) => !c.isDM && c.type !== "im" && !c.meta?.archived);
      let reset = 0;
      for (const ch of channels) {
        // The list is a snapshot: a removal or another admin's update can commit while the
        // preceding channel is being provisioned. Re-read and guard archival inside the write.
        const patched = await patchChannelMeta(ch.slug, (current) => {
          if (current?.archived) return null;
          const base = current ?? defaultChannelMeta({ channelId: ch.channelId, name: ch.name, type: ch.type, isDM: ch.isDM });
          return { ...base, access: orgDefault, manageAccess: "admins", managers: [], allowedUsers: [] };
        });
        if (!patched) continue;
        reset++;
        try {
          await ensureChannelFolder(ch.slug, patched);
        } catch (error) {
          // Removal after this reset committed still wins; provisioning's live guard refuses
          // the write. Keep processing the other channels and count the committed reset.
          if (!["channel_archived", "channel_membership_unverified"].includes(error.code)) throw error;
        }
      }
      await logEvent("channels_access_reset", { count: reset, orgDefault });
      res.json({ ok: true, count: reset, orgDefault });
    } catch (e) {
      next(e);
    }
  });

  // Clear every channel's engine + model + effort overrides so future runs inherit Settings →
  // Engine & runtime again. DMs are deliberately skipped: this action says channels, and their
  // runtime is governed separately by the User/Admin DM templates. Only the runtime triple
  // changes; capabilities, access, tools and credentials are preserved. Effort belongs in the
  // reset because it is part of the same pick (the `/model` wizard sets engine → model → effort in
  // one pass): leaving it behind put a channel on the gateway's default model with a hand-chosen
  // effort it was never meant to keep. Audit-logged.
  //
  // `includeThreads` widens the same reset to the threads that already exist. Channel meta only
  // decides what a NEW thread inherits, so without it a thread someone pinned by hand (`/model` →
  // "just this thread", or a `claude`/`codex` directive) keeps its own engine/model/effort after
  // the reset and looks like the reset did nothing. The UI asks which of the two scopes the
  // operator means; the narrow one stays the default so the wider blast radius is always a choice.
  router.post("/channels/reset-runtime", async (req, res, next) => {
    try {
      const includeThreads = Boolean(req.body?.includeThreads);
      const channels = (await listChannels()).filter((c) => !c.isDM && c.type !== "im" && !c.meta?.archived);
      let reset = 0;
      const resetSlugs = [];
      for (const ch of channels) {
        const patched = await patchChannelMeta(ch.slug, (current) => {
          if (current?.archived) return null;
          const base = current ?? defaultChannelMeta({ channelId: ch.channelId, name: ch.name, type: ch.type, isDM: ch.isDM });
          const cleared = { ...base, engine: "", model: "", effort: "" };
          // A channel whose Approved harnesses leave the inherited harness out keeps its own: the
          // store refuses that clear, and it would refuse every turn there anyway.
          return isChannelEngineApproved(cleared, conversationEngine(cleared)) ? cleared : { ...cleared, engine: base.engine || "" };
        });
        if (patched) {
          reset++;
          resetSlugs.push(ch.slug);
        }
      }
      // A channel skipped by the atomic guard must keep its thread pins too. Re-check each one
      // before clearing pins, since removal may also have committed during a later channel's reset.
      let threads = 0;
      if (includeThreads) {
        for (const slug of resetSlugs) {
          if (!(await getChannelMeta(slug))?.archived) threads += await clearThreadRuntimeOverrides([slug]);
        }
      }
      await logEvent("channels_runtime_reset", { count: reset, includeThreads, threads });
      res.json({ ok: true, count: reset, threads });
    } catch (e) {
      next(e);
    }
  });

  // Resolve a channel id to its index entry, meta, and effective work dir (where CLAUDE.md /
  // MEMORY.md live). Returns null for an unknown channel. Falls back to default meta so a
  // never-configured channel still resolves.
  async function resolveChannelCtx(channelId) {
    const index = await getChannelsIndex();
    const entry = index[channelId];
    if (!entry) return null;
    const meta =
      (await getChannelMeta(entry.slug)) ??
      defaultChannelMeta({ channelId, name: entry.name, type: entry.type, isDM: entry.isDM });
    return { entry, meta, workDir: effectiveWorkDir(entry.slug, meta) };
  }

  // ── Per-channel environment secrets ─────────────────────────────────────────
  // The admin UI authenticates ONE shared admin password, so there is no per-person identity to
  // attribute a write to. Say that plainly in setBy rather than inventing a name.
  // A channel's own CLI logins, injected as process environment at spawn (config/channel-env.js).
  // GET returns names + last4 and NOTHING else; there is no reveal route here or in
  // web/secrets.js, by design — a value that cannot be read back cannot be copied out.
  router.get("/channels/:channelId/env", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      res.json({ vars: listChannelEnv(ctx.meta), suggested: cliEnvKeys(cliIntegrationIds()) });
    } catch (e) {
      next(e);
    }
  });

  // Add or update one variable. The two are the same blind write — the stored value is never read
  // on the way through, so nothing can leak back out of an update.
  router.put("/channels/:channelId/env/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const value = typeof req.body?.value === "string" ? req.body.value : "";
      // The stored key is the canonical (uppercase) spelling, so the audit line names THAT rather
      // than whatever case the caller typed. The mutation still gets the raw name: it folds case
      // itself, and a refusal should quote what the caller actually sent.
      const name = normalizeEnvName(req.params.name);
      let saved;
      try {
        // Function form: read-modify-write inside the store transaction, so two admins adding
        // different variables at the same time can't clobber each other's entry.
        saved = await patchChannelMeta(ctx.entry.slug, (existing) => ({
          env: patchChannelEnv(existing?.env, { set: { name: req.params.name, value, ...swapRuleFieldsFrom(req.body) }, actor: WEB_ADMIN_ACTOR }),
        }));
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      await ensureChannelFolder(ctx.entry.slug, effectiveMeta(saved));
      // Name only. The audit trail must never carry what was set.
      logEvent("channel_env_set", { slug: ctx.entry.slug, name, actor: WEB_ADMIN_ACTOR });
      res.json({ ok: true, vars: listChannelEnv(saved) });
    } catch (e) {
      next(e);
    }
  });

  // Secret ↔ readable for one variable, value untouched (the Slack settings modal's Make readable /
  // Make secret, for the web console). Inside the store transaction like the PUT.
  router.patch("/channels/:channelId/env/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const name = normalizeEnvName(req.params.name);
      let saved;
      let exposure;
      try {
        exposure = parseExposureChange(req.body);
        saved = await patchChannelMeta(ctx.entry.slug, (existing) => ({
          env: patchEnvEntry(existing?.env, req.params.name, { exposure, scopeWhere: "this channel" }),
        }));
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      await ensureChannelFolder(ctx.entry.slug, effectiveMeta(saved));
      logEvent("secret_mode_set", { scope: "channel", slug: ctx.entry.slug, name, exposure, actor: WEB_ADMIN_ACTOR });
      res.json({ ok: true, vars: listChannelEnv(saved) });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/channels/:channelId/env/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const name = normalizeEnvName(req.params.name);
      let saved;
      try {
        saved = await patchChannelMeta(ctx.entry.slug, (existing) => ({ env: patchChannelEnv(existing?.env, { remove: name }) }));
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      await ensureChannelFolder(ctx.entry.slug, effectiveMeta(saved));
      logEvent("channel_env_removed", { slug: ctx.entry.slug, name, actor: WEB_ADMIN_ACTOR });
      res.json({ ok: true, vars: listChannelEnv(saved) });
    } catch (e) {
      next(e);
    }
  });

  // ── Custom MCP connections (gateway/custom-mcps.js) ─────────────────────────
  // A remote MCP server this conversation's runs receive as `custom-<name>`, authenticated with a
  // Bearer token. Same write-only contract as the environment secrets: GET lists name + URL +
  // last4, and there is no reveal route — a token is replaced by entering a new one.
  router.get("/channels/:channelId/custom-mcps", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      res.json({ servers: listCustomMcps(ctx.meta.customMcps, "channel") });
    } catch (e) {
      next(e);
    }
  });

  // Add or update one server. `token` may be omitted on an update to keep the stored one.
  router.put("/channels/:channelId/custom-mcps/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      let servers;
      try {
        servers = await saveChannelCustomMcp(ctx.entry.slug, {
          name: req.params.name,
          url: typeof req.body?.url === "string" ? req.body.url : "",
          token: typeof req.body?.token === "string" ? req.body.token : "",
          authType: req.body?.authType,
          headers: req.body?.headers,
          queryParams: req.body?.queryParams,
        }, { actor: WEB_ADMIN_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, servers });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/channels/:channelId/custom-mcps/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      let servers;
      try {
        servers = await removeChannelCustomMcp(ctx.entry.slug, req.params.name, { actor: WEB_ADMIN_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, servers });
    } catch (e) {
      next(e);
    }
  });

  // ── Email accounts (gateway/email-accounts.js) ───────────────────────────────
  // A mailbox (IMAP + SMTP) this conversation's runs may read and send with through the gateway's
  // email tools. Same write-only contract as the secrets: GET lists servers, users and
  // "has password" only, and there is no reveal route. A PUT logs in to both servers before it
  // stores anything, so it can take several seconds and answers 400 with the failing side.
  router.get("/channels/:channelId/email-accounts", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      res.json({ accounts: listEmailAccounts(ctx.meta.emailAccounts, "channel") });
    } catch (e) {
      next(e);
    }
  });

  // Add or update one account. Passwords may be omitted on an update to keep the stored ones.
  router.put("/channels/:channelId/email-accounts/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      let accounts;
      try {
        accounts = await saveChannelEmailAccount(ctx.entry.slug, emailAccountBody(req), { actor: WEB_ADMIN_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, accounts });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/channels/:channelId/email-accounts/:name", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      let accounts;
      try {
        accounts = await removeChannelEmailAccount(ctx.entry.slug, req.params.name, { actor: WEB_ADMIN_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, accounts });
    } catch (e) {
      next(e);
    }
  });

  // ── Channel memory (MEMORY.md index + memory/ topic files) ──────────────────
  // Markdown is the source of truth; SQLite FTS is a derived cache rebuilt on search. The UI
  // edits MEMORY.md directly and lists topic files. Storage is uncapped; prompt recall is not.
  router.get("/channels/:channelId/memory", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const file = path.join(ctx.workDir, MEM_FILE);
      const stored = await readNoFollow(file); // null = absent OR a refused symlink
      const content = stored ?? "";
      const exists = stored !== null;
      let topics = [];
      try {
        topics = (await readdir(path.join(ctx.workDir, MEM_DIR))).filter((f) => f.endsWith(".md")).sort();
      } catch {
        /* no topics dir yet */
      }
      res.json({
        content,
        exists,
        path: file,
        enabled: memoryEnabled(ctx.meta),
        used: content.length,
        facts: countMemoryFacts(content),
        topics,
      });
    } catch (e) {
      next(e);
    }
  });

  router.put("/channels/:channelId/memory", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const content = typeof req.body?.content === "string" ? req.body.content : "";
      const file = path.join(ctx.workDir, MEM_FILE);
      await ensureRealDir(path.dirname(file));
      await writeNoFollow(file, content);
      res.json({ ok: true, path: file, used: content.length, facts: countMemoryFacts(content) });
    } catch (e) {
      next(e);
    }
  });

  // ── Channel instructions (CLAUDE.md) ────────────────────────────────────────
  // The channel's CLAUDE.md IS the channel's own instructions: user/agent-owned, persistent,
  // never regenerated. The gateway contributes only a managed block on top (global instructions +
  // Slack guide + memory note) — returned separately here so the UI can show it read-only. The
  // editor edits the channel-owned section of the REAL file; a content hash detects concurrent
  // edits (e.g. the agent adding a rule while the editor is open). Channels on a custom
  // (real-project) working folder have no managed block — the whole project file is edited raw.
  const fileHash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

  router.get("/channels/:channelId/instructions", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const custom = ctx.workDir !== workspaceFolder(ctx.meta?.workspaceLink?.slug || ctx.entry.slug, ctx.meta?.workspaceLink?.platform || ctx.meta?.platform);
      const file = path.join(ctx.workDir, "CLAUDE.md");
      let raw = await readNoFollow(file);
      if (raw === null && !custom && !ctx.meta?.archived) {
        // Default folder never provisioned yet — materialize it so the editor shows reality.
        await ensureChannelFolder(ctx.entry.slug, effectiveMeta(ctx.meta));
        raw = await readNoFollow(file); // still null when the agentsFile toggle is off
      }
      raw ??= "";
      const eff = effectiveMeta(ctx.meta);
      res.json({
        channel: custom ? raw : splitGatewayBlock(raw).rest.trim(),
        global: custom ? "" : gatewayInstructionsBlock(eff).split("\n").slice(1, -1).join("\n"),
        path: file,
        customFolder: custom,
        hash: fileHash(raw),
      });
    } catch (e) {
      next(e);
    }
  });

  router.put("/channels/:channelId/instructions", async (req, res, next) => {
    try {
      const ctx = await resolveChannelCtx(req.params.channelId);
      if (!ctx) return res.status(404).json({ error: "unknown channel" });
      const custom = ctx.workDir !== workspaceFolder(ctx.meta?.workspaceLink?.slug || ctx.entry.slug, ctx.meta?.workspaceLink?.platform || ctx.meta?.platform);
      const file = path.join(ctx.workDir, "CLAUDE.md");
      const body = typeof req.body?.channel === "string" ? req.body.channel : "";
      const cur = (await readNoFollow(file)) ?? ""; // absent, or a refused symlink
      const expected = typeof req.body?.hash === "string" ? req.body.hash : "";
      if (expected && expected !== fileHash(cur)) {
        return res.status(409).json({ error: "The file changed since you loaded it (agent or another editor). Reload and re-apply your edit." });
      }
      let content;
      if (custom) {
        content = body; // raw project file — written as-is, no managed block
      } else {
        const eff = effectiveMeta(ctx.meta);
        const own = body.trim() || channelSeed(ctx.entry.name || ctx.entry.slug);
        content = `${gatewayInstructionsBlock(eff)}\n\n${own.replace(/\s+$/, "")}\n`;
      }
      await ensureRealDir(path.dirname(file));
      await writeNoFollow(file, content);
      res.json({ ok: true, hash: fileHash(content) });
    } catch (e) {
      next(e);
    }
  });

  // A channel gate can also refuse AFTER the write guard above: the instructions editor
  // provisioning a folder on GET, or a Slack reconnect between the guard and a
  // route's ensureChannelFolder. Thrown to the web error handler, those reached the admin as a bare
  // 409 "bad request"; answer them with the same reason and status as the guard and the run API.
  router.use((error, _req, res, next) => {
    const refusal = channelGateRefusal(error);
    if (!refusal || res.headersSent) return next(error);
    return res.status(refusal.status).json({ error: refusal.error, code: refusal.code });
  });
  return router;
}
