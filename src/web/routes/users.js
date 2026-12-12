import { createUserAutoApprovalRouter } from "./user-auto-approval.js";
import { assertNewConnectionSelections, oneConnectionList } from "../../gateway/connection-selection.ts";

// A person's grants hold ONE list of selected connections (config/connection-list.ts).
const assertNewPersonalSelections = (_list, selections, previous) => assertNewConnectionSelections(oneConnectionList(), selections, previous);
// User admin routes: the masked user list and per-user save (approval/admin flags, personal
// preferences, and write-only tokens). Split from admin.js; mounted by createAdminRouter so every
// URL is unchanged.
import { Router } from "express";
import { getUsers, getUser, setUser } from "../../config/store.js";
import { setManualUserApproval } from "../../config/user-approval.ts";
import { getDefaultNudges, userNudgesEnabled } from "../../config/settings.js";
import { userReplyMentionsEnabled } from "../../config/user-preferences.js";
import { logEvent } from "../../util/logger.js";
import { cleanAccessGrants } from "./helpers.js";
import { foreignPersonalSkillError, newForeignPersonalSkillGrants } from "../../gateway/access-grants.js";
import { getSkill } from "../../gateway/skills/catalog.js";
import { adminActorOf, adminDoor } from "../admin-runtime-door.ts";
import { prepareSettingsChange } from "../../gateway/settings/service.ts";
// A person's OWN environment secrets (config/scoped-env.js). Same write-only contract as a
// channel's: listUserEnv's masked shape is the only thing that may leave the process.
import { listUserEnv, patchSecretEntry, patchUserEnv } from "../../config/scoped-env.js";
import { listEnvVars, normalizeEnvName, parseExposureChange, swapRuleFieldsFrom } from "../../config/channel-env.js";
import { listCustomMcps } from "../../gateway/custom-mcps.js";
import { listUserCustomMcps, removeUserCustomMcp, saveUserCustomMcp } from "../../gateway/custom-mcp-store.js";
import { listEmailAccounts } from "../../gateway/email-accounts.js";
import { listUserEmailAccounts, removeUserEmailAccount, saveUserEmailAccount } from "../../gateway/email-account-store.js";
import { emailAccountBody } from "./channels.js";
import { loadComposioInventory } from "../../gateway/composio-inventory.js";
import { adminSession } from "../auth.js";
import { activityIdentityPlatform, setActivityIdentities } from "../../config/activity-identities.js";

// The user listing is built field by field, never `...u`. That is the property that matters here:
// a stored user record can carry secrets this file has never heard of — a personal token from an
// integration that has since been retired — and only an explicit allowlist keeps those out of the
// response. Add a field here on purpose or it does not ship. (See config/dead-fields.js for the
// other half: the retired fields are also removed from the stored records.)
// The admin UI authenticates ONE shared admin password, so there is no per-person identity to
// attribute a write to. Say that plainly rather than inventing a name.
const USER_SECRET_ACTOR = "admin UI";

function maskUsers(users) {
  const out = {};
  for (const [id, u] of Object.entries(users)) {
    const token = u.composioToken || "";
    out[id] = {
      name: u.name || "",
      activityPlatform: activityIdentityPlatform(id, u),
      activityIdentities: Array.isArray(u.activityIdentities) ? u.activityIdentities : [],
      isAdmin: Boolean(u.isAdmin),
      approved: Boolean(u.approved),
      nudges: userNudgesEnabled(u),
      replyMentions: userReplyMentionsEnabled(u),
      hasComposioToken: Boolean(token),
      composioTokenLast4: token ? token.slice(-4) : "",
      composioTokenLabel: u.composioTokenLabel || "",
      // Names + last4 only, like every other secret surface. Listing them here is what makes the
      // scope administrable at all: nobody but the person can see them from chat.
      secrets: listEnvVars(u.env),
      // Name, server name, URL and last4 only — the token is write-only (gateway/custom-mcps.js).
      customMcps: listCustomMcps(u.customMcps, "user"),
      // Servers, users and "has password" only — passwords are write-only (gateway/email-accounts.js).
      emailAccounts: listEmailAccounts(u.emailAccounts, "user"),
      ...cleanAccessGrants(u),
    };
  }
  return out;
}

function foldSearch(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();
}

// Search only the already-masked representation. Besides keeping retired/unknown secret fields
// out of the index, this makes the searchable vocabulary exactly match what the table can show:
// identity, its one visible role, and which token-provider dots are filled.
export function filterUsersForSearch(users, query) {
  const terms = foldSearch(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return users;

  return Object.fromEntries(Object.entries(users).filter(([id, user]) => {
    const role = user.isAdmin ? "admin" : user.approved ? "approved" : "no access";
    const tokens = [
      user.hasComposioToken ? "composio c token configured set" : "",
      !user.hasComposioToken ? "no tokens" : "",
    ];
    const reminders = user.nudges ? "reminders on enabled" : "reminders off disabled";
    const haystack = foldSearch([user.name, id, role, reminders, ...tokens].join(" "));
    return terms.every((term) => haystack.includes(term));
  }));
}

export function createUsersRouter({ slack, composioInventory = loadComposioInventory, validateMcpSelections = assertNewPersonalSelections } = {}) {
  const router = Router();
  router.use(createUserAutoApprovalRouter({ slack }));

  // Admin-authenticated metadata only. A person's inventory never falls back to shared keys.
  router.get("/users/:userId/composio-connections", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const record = await getUser(req.params.userId);
      if (!record) return res.status(404).json({ error: "unknown user" });
      res.json(await composioInventory({ kind: "user", id: req.params.userId, record }));
    } catch (error) { next(error); }
  });

  // ── Users ─────────────────────────────────────────────────────────────────
  router.get("/users", async (req, res, next) => {
    try {
      const users = maskUsers(await getUsers());
      // Bound an otherwise harmless query so one request cannot make a needlessly giant search
      // string. Express may represent repeated query keys as an array; the first value wins.
      const rawQuery = Array.isArray(req.query.q) ? req.query.q[0] : req.query.q;
      const query = typeof rawQuery === "string" ? rawQuery.slice(0, 200) : "";
      res.json({ users: filterUsersForSearch(users, query) });
    } catch (e) {
      next(e);
    }
  });

  // Push the organization default onto every existing user. New users capture the same setting
  // at first sight; this bulk action intentionally replaces personal overrides.
  router.post("/users/reset-nudges", async (_req, res, next) => {
    try {
      const nudges = getDefaultNudges();
      const users = await getUsers();
      let reset = 0;
      for (const userId of Object.keys(users)) {
        await setUser(userId, { nudges });
        reset++;
      }
      await logEvent("users_nudges_reset", { count: reset, nudges });
      res.json({ ok: true, count: reset, nudges });
    } catch (error) {
      next(error);
    }
  });

  // ── One person's own environment secrets ────────────────────────────────────
  // Injected only into runs this person authored, in every conversation they talk in. Separate
  // routes rather than fields on the user PUT: a secret write is a single blind overwrite that
  // must not ride along with an unrelated profile save, and the audit line carries the NAME only.
  router.get("/users/:userId/env", async (req, res, next) => {
    try {
      res.json({ vars: await listUserEnv(req.params.userId) });
    } catch (e) {
      next(e);
    }
  });

  router.put("/users/:userId/env/:name", async (req, res, next) => {
    try {
      const { userId } = req.params;
      const value = typeof req.body?.value === "string" ? req.body.value : "";
      // The stored key is the canonical (uppercase) spelling, so the audit line names THAT; the
      // mutation still gets the raw name so a refusal quotes what the caller actually sent.
      const name = normalizeEnvName(req.params.name);
      let vars;
      try {
        vars = await patchUserEnv(userId, { set: { name: req.params.name, value, ...swapRuleFieldsFrom(req.body) }, actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      logEvent("user_env_set", { user: userId, name, actor: USER_SECRET_ACTOR });
      res.json({ ok: true, vars });
    } catch (e) {
      next(e);
    }
  });

  // Secret ↔ readable for one of this person's variables, value untouched.
  router.patch("/users/:userId/env/:name", async (req, res, next) => {
    try {
      const { userId } = req.params;
      const name = normalizeEnvName(req.params.name);
      try {
        const exposure = parseExposureChange(req.body);
        await patchSecretEntry({ scope: "personal", userId, name: req.params.name, exposure });
        logEvent("secret_mode_set", { scope: "personal", user: userId, name, exposure, actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, vars: await listUserEnv(userId) });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/users/:userId/env/:name", async (req, res, next) => {
    try {
      const { userId } = req.params;
      const name = normalizeEnvName(req.params.name);
      let vars;
      try {
        vars = await patchUserEnv(userId, { remove: name });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      logEvent("user_env_removed", { user: userId, name, actor: USER_SECRET_ACTOR });
      res.json({ ok: true, vars });
    } catch (e) {
      next(e);
    }
  });

  // ── One person's own custom MCP connections (gateway/custom-mcps.js) ───────
  // Injected as `my-<name>` only into runs this person authored. Write-only like their secrets.
  router.get("/users/:userId/custom-mcps", async (req, res, next) => {
    try {
      res.json({ servers: await listUserCustomMcps(req.params.userId) });
    } catch (e) {
      next(e);
    }
  });

  router.put("/users/:userId/custom-mcps/:name", async (req, res, next) => {
    try {
      let servers;
      try {
        servers = await saveUserCustomMcp(req.params.userId, {
          name: req.params.name,
          url: typeof req.body?.url === "string" ? req.body.url : "",
          token: typeof req.body?.token === "string" ? req.body.token : "",
          authType: req.body?.authType,
          headers: req.body?.headers,
          queryParams: req.body?.queryParams,
        }, { actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, servers });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/users/:userId/custom-mcps/:name", async (req, res, next) => {
    try {
      let servers;
      try {
        servers = await removeUserCustomMcp(req.params.userId, req.params.name, { actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, servers });
    } catch (e) {
      next(e);
    }
  });

  // ── One person's own email accounts (gateway/email-accounts.js) ─────────────
  // Usable only in runs this person authored. Write-only like their secrets; a PUT logs in to
  // both servers before storing anything.
  router.get("/users/:userId/email-accounts", async (req, res, next) => {
    try {
      res.json({ accounts: await listUserEmailAccounts(req.params.userId) });
    } catch (e) {
      next(e);
    }
  });

  router.put("/users/:userId/email-accounts/:name", async (req, res, next) => {
    try {
      let accounts;
      try {
        accounts = await saveUserEmailAccount(req.params.userId, emailAccountBody(req), { actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, accounts });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/users/:userId/email-accounts/:name", async (req, res, next) => {
    try {
      let accounts;
      try {
        accounts = await removeUserEmailAccount(req.params.userId, req.params.name, { actor: USER_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      res.json({ ok: true, accounts });
    } catch (e) {
      next(e);
    }
  });

  // Mounted behind the admin API auth stack. A link says two accounts are the same person: their
  // conversations are combined in Activity, and the person can work with a linked account's
  // conversations from a call or a direct message, acting as that account (never with more than
  // that account may do on its own).
  router.put("/users/:userId/activity-identities", async (req, res, next) => {
    try {
      const activityIdentities = await setActivityIdentities(req.params.userId, req.body?.activityIdentities);
      await logEvent("user_activity_identities_changed", { user: req.params.userId, actor: USER_SECRET_ACTOR });
      res.json({ ok: true, activityIdentities });
    } catch (error) {
      if (error?.code === "invalid_activity_identities") return res.status(error.status || 400).json({ error: error.message });
      next(error);
    }
  });

  router.put("/users/:userId", async (req, res, next) => {
    try {
      const actor = adminSession(req);
      const { userId } = req.params;
      const body = req.body ?? {};
      if (Object.hasOwn(body, "replyMentions") && typeof body.replyMentions !== "boolean") {
        return res.status(400).json({ error: "replyMentions must be a boolean" });
      }
      const patch = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (typeof body.isAdmin === "boolean") patch.isAdmin = body.isAdmin;
      // The person's own settings this page changes — reminders, reply mentions and the personal
      // Composio account — are the settings layer's (src/gateway/settings/personal.ts): its one
      // writer, its audit rows naming this console, and on a removal the label and the live relays
      // go with the token. Only a non-empty token is sent (write-only field); the label is a plain
      // note that always round-trips, an empty string clearing it.
      const personal = {
        "personal.nudges": typeof body.nudges === "boolean" ? body.nudges : undefined,
        "personal.replyMentions": typeof body.replyMentions === "boolean" ? body.replyMentions : undefined,
        "personal.composioToken": body.clearComposioToken === true ? "" : typeof body.composioToken === "string" && body.composioToken.length > 0 ? body.composioToken : undefined,
        "personal.composioLabel": typeof body.composioTokenLabel === "string" ? body.composioTokenLabel : undefined,
      };
      const personalChanges = Object.entries(personal).filter(([, value]) => value !== undefined).map(([key, value]) => ({ key, value }));
      const personalDoorOfReq = adminDoor(adminActorOf(req));
      const preparePersonal = () => prepareSettingsChange({ target: { userId }, scope: "person", changes: personalChanges }, personalDoorOfReq);
      if (personalChanges.length) {
        const checked = await preparePersonal();
        if ("refusal" in checked) return res.status(400).json({ error: checked.refusal.text, setting: checked.refusal.key });
      }
      if (body.accessGrants && typeof body.accessGrants === "object" && !Array.isArray(body.accessGrants))
        Object.assign(patch, cleanAccessGrants(body.accessGrants));

      // A person may hold only their OWN personal skills. Refuse adding someone else's; a stored
      // one (from before this check) is left for the admin to untick and is skipped at run time.
      if (patch.skills) {
        const foreign = newForeignPersonalSkillGrants(patch.skills, (await getUser(userId))?.skills, { ownerId: userId, lookupSkill: getSkill });
        if (foreign.length) return res.status(400).json({ error: foreignPersonalSkillError(foreign) });
        // A grant the admin adds here is the admin's, not one made through a department's
        // availability: it never lapses with the department (access-grants.js). Grants the person
        // already held keep their record.
        const stored = await getUser(userId);
        if (Array.isArray(stored?.departmentSkillGrants)) {
          const before = new Set((stored.skills || []).map((name) => String(name).toLowerCase()));
          const after = new Set(patch.skills.map((name) => String(name).toLowerCase()));
          patch.departmentSkillGrants = stored.departmentSkillGrants.filter((name) => before.has(String(name).toLowerCase()) && after.has(String(name).toLowerCase()));
        }
      }
      if (patch.allowedMcps) {
        const current = await getUser(userId);
        try { await validateMcpSelections("claude", patch.allowedMcps, current?.allowedMcps); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      // MCP validation may yield while another administrator revokes this actor. Never let
      // an already-admitted request restore its author's role after that revocation. Routers
      // mounted independently in local fixtures have no ambient dashboard session to recheck.
      if (actor) {
        const currentActor = adminSession(req);
        if (!currentActor || currentActor.token !== actor.token || currentActor.authVersion !== actor.authVersion) {
          return res.status(401).json({ error: "Administrator access changed. Sign in again before saving this user." });
        }
      }
      // The personal change is the one part of this save the layer may still refuse (a stale row,
      // Composio switched to SDK mode since the check above), so on an existing account it is
      // made FIRST: a refusal then leaves the whole save unwritten. A settings change never
      // creates an account, so for a new one the record is written first, as before the layer.
      const commitPersonal = async () => {
        const prepared = await preparePersonal();
        return "refusal" in prepared ? { ok: false, refusal: prepared.refusal } : prepared.commit();
      };
      const existed = personalChanges.length ? Boolean(await getUser(userId)) : true;
      if (personalChanges.length && existed) {
        const done = await commitPersonal();
        if (!done.ok) return res.status(400).json({ error: done.refusal.text, setting: done.refusal.key });
      }
      // An approval decided here is the same write, with the same audit event, as the admin's
      // approval card (config/user-approval.ts).
      let saved = typeof body.approved === "boolean"
        ? await setManualUserApproval(userId, { approved: body.approved, decidedBy: USER_SECRET_ACTOR, source: "admin_ui", patch })
        : await setUser(userId, patch);
      if (personalChanges.length && !existed) {
        const done = await commitPersonal();
        if (!done.ok) return res.status(400).json({ error: done.refusal.text, setting: done.refusal.key });
      }
      if (personalChanges.length) saved = { ...saved, ...((await getUser(userId)) || {}) };
      res.json({
        ok: true,
        user: {
          name: saved.name,
          isAdmin: saved.isAdmin,
          approved: saved.approved,
          nudges: userNudgesEnabled(saved),
          replyMentions: userReplyMentionsEnabled(saved),
          hasComposioToken: Boolean(saved.composioToken),
          ...cleanAccessGrants(saved),
        },
        // What the approval decision meant for conversations' named members, for the page to say:
        // the lists a person who stopped being a user was taken off, and on an approval the
        // restricted conversations that already named them and admit them from now on.
        removedNamedMembers: saved.removedNamedMembers || [],
        namedMemberRemovalErrors: saved.namedMemberRemovalErrors || [],
        namedIn: saved.namedIn || [],
      });
    } catch (e) {
      next(e);
    }
  });

  router.use((error, _req, res, next) => {
    if (error?.code === "license_registration_limit") return res.status(403).json({ error: error.message, code: error.code });
    next(error);
  });
  return router;
}
