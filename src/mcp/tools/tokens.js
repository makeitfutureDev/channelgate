// Personal token tools for the gateway control MCP server: set/clear the author's own
// Composio tokens, plus the ENVIRONMENT secrets — one listing across all three
// scopes and one setter/remover for the two that have no channel to hang a modal off (a
// personal secret is set from the author's DM, an organization one belongs to the deployment).
// Split out of gateway-server.js — registered via register(server, ctx).
//
// The channel's own secrets are WRITTEN where they were: the Slack Secrets modal and the admin UI.
import { z } from "zod";
import { changePersonalSettings } from "../../gateway/personal-settings.ts";
import { NO_ORIGIN, personalToolDoor } from "./settings.ts";
import { listOrgEnv, listUserEnv, patchOrgEnv, patchSecretEntry, patchUserEnv } from "../../config/scoped-env.js";
import { engineHostsFor } from "../../gateway/egress/engine-hosts.js";
import { hostMatches } from "../../gateway/egress/rules.js";
import { normalizeRuleHost } from "../../gateway/egress/catalog-rules.js";
import { listChannelEnv, normalizeEnvName } from "../../config/channel-env.js";
import { logEvent } from "../../util/logger.js";
import { setterMention } from "../../config/setter-identity.ts";
import { getContainerRuntime } from "../../config/settings.js";
import { audience } from "../tool-audience.ts";

// Masked, never valued — the same write-only shape every other secret surface returns.
// The egress proxy's view of one secret (config/channel-env.js listEnvVars): protected = a proxy-mode
// container receives a placeholder swapped only on these hosts; unprotected = the raw value.
function egressNote(v, { bridge = false, strict = false } = {}) {
  if (v.approval === true) {
    const hosts = (v.hosts || []).join(", ");
    return ` — hidden (placeholder); approved servers: ${hosts || "none yet — the first use on a server asks an admin"}${v.exposureChoice === "hidden" ? " [set hidden]" : ""}`;
  }
  if (v.protected === true) return ` — protected via egress proxy (${(v.hosts || []).join(", ")})`;
  if (v.protected === false) {
    const withheld = strict && !bridge && v.exposureChoice !== "readable";
    return ` — readable (${withheld ? "withheld by strict mode" : "raw"})${v.exposureChoice === "readable" ? " [set readable]" : " [auto: used outside HTTPS]"}`;
  }
  return "";
}

function protectionNote(saved) {
  if (!saved) return "";
  if (saved.approval) return ` (hidden: containers get a placeholder; its first use on each new server asks an admin${saved.hosts.length ? ` — approved so far: ${saved.hosts.join(", ")}` : ""})`;
  return saved.protected ? ` (protected via egress proxy on ${saved.hosts.join(", ")})` : " (readable: containers receive the raw value, because it looks like a password, connection string or signing key — set_secret_mode hidden if it is a web API token)";
}

// The remaining raw (unruled) secrets as a FINDING, not a state: what happens to each one in a
// container and the one fix. "" when every listed secret has a rule.
export function unruledFinding(names = [], { bridge = false, strict = true, explicitReadable = [] } = {}) {
  const explicit = explicitReadable.length
    ? `\n\n**Explicit readable:** ${[...explicitReadable].sort().map((name) => `\`${name}\``).join(", ")}: injected RAW into containers (explicit readable choice, including in strict mode).`
    : "";
  if (!names.length) return explicit;
  const list = names.sort().map((name) => `\`${name}\``).join(", ");
  const underProxy = strict ? "WITHHELD from containers (strict mode)" : "injected RAW into containers";
  const effect = bridge ? `injected raw today (the LEGACY bridge mode), and ${underProxy.replace(/^WITHHELD/, "withheld").replace(/^injected RAW/, "raw")} once the egress proxy is on` : underProxy;
  return `\n\n**Finding:** ${names.length} secret${names.length === 1 ? " is" : "s are"} READABLE — ${list}: ${effect}. For a mail or database password, a connection string or a signing key that needs the real value, explicitly choose \`set_secret_mode\` readable; for a web API token, \`set_secret_mode\` hidden gives containers a placeholder instead.${explicit}`;
}

function renderVars(vars, empty, runtime = {}) {
  if (!vars.length) return empty;
  return vars
    .map((v) => `• \`${v.name}\`${v.last4 ? ` (…${v.last4})` : ""}${v.provider && v.provider !== "local" ? ` via ${v.provider}` : ""}${setterMention(v.setBy) ? ` — set by ${setterMention(v.setBy)}` : ""}${egressNote(v, runtime)}${v.resolvable === false ? " ⚠️ unresolvable provider" : ""}`)
    .join("\n");
}

export function register(server, ctx) {
  const { createdBy, text, requireAdmin, requireManage, principalTrusted, loadMeta, slug, channelId } = ctx;

  // Every secret mutation made here is audited: the set/remove kinds are the SAME ones the admin
  // API, the Slack forms and the Activity settings record (user_env_set, org_env_removed, …), so
  // the trail does not depend on which surface changed it; secret_mode_set and secret_host_approved
  // are shared with the first-use approval card (gateway/secret-host-approvals.js). Names, scope,
  // actor and the conversation it was asked from — never a value. Logged only after the store
  // accepted the change. A call applied on a card's click still acts as its requester (`actor`);
  // `approvedBy` names who clicked.
  const approvedBy = String(ctx.approvedBy || "");
  const auditSecret = (event, { scope, name, ...fields }) =>
    logEvent(event, {
      scope,
      ...(scope === "personal" ? { user: createdBy } : {}),
      name: normalizeEnvName(name),
      actor: createdBy,
      ...(approvedBy ? { approvedBy } : {}),
      via: "gateway_tool",
      channel: channelId || "",
      slug: slug || "",
      ...fields,
    });

  // The requester's OWN settings go through the settings layer's tool door (./settings.ts): the
  // one writer, the audit row, and the rule that only a person the gateway vouched for, in a turn
  // they started, changes them. A refusal answers in the layer's words; nothing is written.
  const changeOwn = async (changes, after = "") => {
    if (!ctx.origin) return { ...text(`🚫 ${NO_ORIGIN} Nothing was changed.${after}`), isError: true };
    const result = await changePersonalSettings(await personalToolDoor(ctx), changes);
    return result.ok ? null : { ...text(`🚫 ${result.refusal.text} Nothing was changed.${after}`), isError: true };
  };

  server.registerTool(
    "set_my_reply_mentions",
    audience("everyone", {
      description: "Turn automatic mentions at the end of YOUR OWN replies on or off across channels. New users start off; existing users keep on until they opt out. DMs never add an automatic mention. This only changes the verified requester, never another user.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!principalTrusted || !createdBy) return text("No verified user context — change this preference from your own chat message.");
      if (typeof enabled !== "boolean") return text("enabled must be a boolean.");
      const refusal = await changeOwn({ "personal.replyMentions": enabled });
      if (refusal) return refusal;
      return text(`Automatic reply mentions are now ${enabled ? "on" : "off"} for you. This applies to following replies outside DMs.`);
    }
  );

  server.registerTool(
    "set_my_voice_auto_start",
    audience("everyone", {
      description: "Turn YOUR OWN voice auto-start on or off: when on, a voice clip you reply with in a thread where this agent answered last starts the agent without an @mention or reaction. Never applies to top-level messages, direct messages, a clip that mentions someone, or a thread where another agent spoke after this one. Works in every thread on chat systems that deliver unmentioned thread replies; on some it needs an administrator to turn that delivery on. Off by default. This only changes the verified requester, never another user.",
      inputSchema: { enabled: z.boolean() },
    }),
    async ({ enabled }) => {
      if (!principalTrusted || !createdBy) return text("No verified user context — change this preference from your own chat message.");
      if (typeof enabled !== "boolean") return text("enabled must be a boolean.");
      const refusal = await changeOwn({ "personal.voiceAutoStart": enabled });
      if (refusal) return refusal;
      return text(`Voice auto-start is now ${enabled ? "on" : "off"} for you. ${enabled ? "Reply with a voice clip in a thread where I answered last and I start without a mention." : "Mention me or react 🤖 to start on a voice clip."}`);
    }
  );

  // ── Personal Composio token (any user, for themselves) ─────────────────────────
  // Token-entry tools: the secret arrives inside a Slack message, so it sits in Slack history (and
  // search) until the author deletes that message. Harden what we control: the saved token is NEVER
  // echoed back (not even a masked tail) and the reply tells the user to delete the source message
  // NOW. A DM-modal/web-only entry flow would remove the exposure entirely — out of scope here.
  // Personal tokens belong to a verified person. An HTTP run API turn names an author it never
  // proved, so it acts as the API principal and has no personal record to write.
  const NO_PERSONAL_CONTEXT = "No verified user context — personal tokens can only be changed from your own Slack message.";
  const DELETE_MSG_WARNING =
    "\n⚠️ Now DELETE the Slack message that contained the token — it stays readable in Slack " +
    "history (and search) for everyone in this conversation until you do.";

  server.registerTool(
    "set_my_composio_token",
    audience("everyone", {
      description:
        "Set YOUR OWN personal Composio token (x-consumer-api-key) so your messages can use your " +
        "Composio tools. IMPORTANT: send it in a DM with the bot, never in a shared channel, and " +
        "DELETE the message containing the token immediately after — it stays readable in Slack " +
        "history until you do. Use clear_my_composio_token to remove it.",
      inputSchema: { token: z.string() },
    }),
    async ({ token }) => {
      if (!principalTrusted || !createdBy) return text(NO_PERSONAL_CONTEXT);
      const t = (token || "").trim();
      if (!t) return text("Paste your Composio API key.");
      // Outside the person's own direct message the layer refuses a secret: the warning still
      // applies, because the key is already in that conversation's history.
      const refusal = await changeOwn({ "personal.composioToken": t }, DELETE_MSG_WARNING);
      if (refusal) return refusal;
      return text(`✅ Saved your Composio token. It'll be used for your messages.${DELETE_MSG_WARNING}`);
    }
  );

  server.registerTool(
    "clear_my_composio_token",
    audience("everyone", { description: "Remove YOUR OWN Composio token.", inputSchema: {} }),
    async () => {
      if (!principalTrusted || !createdBy) return text(NO_PERSONAL_CONTEXT);
      // The layer's one writer takes the label with the token and drops the live relays now: a
      // container run relays the token daemon-side for the life of its capability.
      const refusal = await changeOwn({ "personal.composioToken": "" });
      if (refusal) return refusal;
      return text("🗑️ Removed your Composio token.");
    }
  );

  // ── YOUR OWN environment secrets ──────────────────────────────────────────────
  // Injected as process environment into runs THIS person authored, in every conversation they
  // talk in, and into nobody else's turn in those same conversations. A signed run capability is
  // what names the author, so an unverified principal gets no personal scope at all — the same
  // rule that withholds the personal Composio token.
  const requireSelf = () => (principalTrusted && createdBy ? "" : "No verified user context — personal secrets can only be changed from your own message.");

  // ── Environment secrets: ONE tool per verb, the scope is an argument ─────────────
  // Three scopes (organization → personal → conversation, most specific wins) but one mental
  // model, so the listing is one call that shows everything a run receives, filterable. Values
  // never come back through any of these — a secret is what a run's PROCESS gets, never what the
  // model's context gets — only names, providers, masked tails and who set them. Writes stay
  // where they were: personal (self) and organization (admins, approval-gated); a conversation's
  // own secrets are set in its Secrets modal or the admin UI, never pasted into a shared channel.
  const SCOPES = ["organization", "personal", "conversation"];
  const scopeOf = (value, fallback) => {
    const scope = String(value || fallback).trim().toLowerCase();
    if (scope === "org") return "organization";
    if (scope === "channel" || scope === "chat") return "conversation";
    if (scope === "my" || scope === "user" || scope === "own") return "personal";
    return scope;
  };
  const requireOrgAdmin = async () => ((await requireAdmin()) ? "" : "Only organization admins can change the organization's secrets.");

  server.registerTool(
    "list_secrets",
    audience("everyone", {
      description:
        "List the environment secrets a run in this conversation receives — NAMES only, with the " +
        "provider, a masked tail and who set them; values are never returned by anything. `scope` " +
        "filters: `organization` (shared by every conversation), `personal` (yours, injected only " +
        "into runs you author), `conversation` (this conversation's own), or `all` (default). Live: " +
        "a secret added a moment ago is listed at once, even though a process that already started " +
        "keeps the environment it started with.",
      inputSchema: { scope: z.enum(["all", "organization", "personal", "conversation", "org", "channel", "my"]).optional() },
    }),
    async ({ scope } = {}) => {
      const wanted = scopeOf(scope, "all");
      const sections = [];
      const runtime = getContainerRuntime();
      const bridge = runtime.egressMode === "bridge";
      const strict = runtime.egressSecretsStrict !== false;
      // Keep the most specific listed row for each name, just as the spawn resolver does.
      // Explicit readable choices are injected even under strict; automatic ones are withheld.
      const effective = new Map();
      const noteUnruled = (vars) => { for (const v of vars || []) effective.set(v.name, v); return vars; };
      const admin = await requireAdmin();
      if (wanted === "all" || wanted === "organization") {
        // Every run is told the organization NAMES in its prompt already; the tails and authors
        // are the admin surface's, like the UI.
        // Protection is a rule fact, not a secret: shown to everyone who sees the names.
        const vars = noteUnruled(listOrgEnv().map((v) => (admin ? v : { name: v.name, provider: v.provider, resolvable: v.resolvable, protected: v.protected, hosts: v.hosts, exposure: v.exposure, approval: v.approval, exposureChoice: v.exposureChoice, exposureReason: v.exposureReason })));
        sections.push(`**Organization** (every conversation)\n${renderVars(vars, "_None set._", { bridge, strict })}`);
      }
      if (wanted === "all" || wanted === "personal") {
        const refusal = requireSelf();
        sections.push(`**Personal** (yours; only runs you author)\n${refusal ? `_${refusal}_` : renderVars(noteUnruled(await listUserEnv(createdBy)), "_None set._", { bridge, strict })}`);
      }
      if (wanted === "all" || wanted === "conversation") {
        const meta = (await loadMeta?.()) || {};
        sections.push(`**This conversation**\n${renderVars(noteUnruled(listChannelEnv(meta)), "_None set — the Secrets modal (/secrets) or the admin UI adds one._", { bridge, strict })}`);
      }
      if (!sections.length) return text(`Unknown scope \`${scope}\`. Use one of: all, ${SCOPES.join(", ")}.`);
      const egressFootnote = bridge
        ? " The gateway runs the LEGACY open-bridge egress mode, so every value — protected or not — is injected raw into containers."
        : strict
          ? " In a container a protected secret is a placeholder that only works through the gateway's egress proxy on its hosts; an automatically readable one is withheld (strict mode), while an explicitly readable one is injected raw."
          : " In a container a protected secret is a placeholder that only works through the gateway's egress proxy on its hosts; an unprotected one is the raw value (set `hosts` with set_secret to protect it).";
      const unruled = [...effective.values()].filter((v) => v.protected === false);
      const automatic = unruled.filter((v) => v.exposureChoice !== "readable").map((v) => v.name);
      const explicitReadable = unruled.filter((v) => v.exposureChoice === "readable").map((v) => v.name);
      return text(`${sections.join("\n\n")}${unruledFinding(automatic, { bridge, strict, explicitReadable })}\n\n_Most specific wins when names collide: conversation over personal over organization. A process that already started keeps its environment; a new one has these.${egressFootnote}_`);
    }
  );

  server.registerTool(
    "set_secret",
    audience("everyone", {
      description:
        "Set an environment secret. `scope`: `personal` (default) = YOUR OWN, injected into every " +
        "run you author in any conversation and never into anyone else's; `organization` (ADMINS) = " +
        "shared by EVERY conversation's runs — for a credential the whole deployment uses, not one " +
        "team's account. A conversation's own secret of the same name still wins there. Write-only: " +
        "nothing can read the value back. IMPORTANT: send it in a DM with the bot, never in a shared " +
        "channel, and DELETE the message containing it immediately after. A conversation's own " +
        "secrets are set in its Secrets modal or the admin UI, not here. Optional `hosts` (with " +
        "`headers`, `format`) declares where the gateway's egress proxy may use it: a container then " +
        "holds only a placeholder, swapped for the real value on those hosts alone. Well-known names " +
        "(GitHub, Vercel, Supabase, Make, Composio tokens) are protected without it. Never declare a " +
        "multi-tenant suffix such as *.vercel.app or *.github.io — it covers other customers' sites. " +
        "Optional `mode`: auto (default) / hidden / readable — how containers receive it; hidden without " +
        "`hosts` stays readable if the name or value shows it is used outside HTTPS (SMTP, database, " +
        "signing key). Left out on an update, the stored choice is kept.",
      inputSchema: {
        name: z.string(),
        value: z.string(),
        scope: z.enum(["personal", "organization", "my", "org"]).optional(),
        hosts: z.array(z.string()).max(16).optional(),
        mode: z.enum(["auto", "hidden", "readable"]).optional(),
        headers: z.array(z.string()).max(8).optional(),
        format: z.enum(["bearer", "raw", "basic-password", "basic-user"]).optional(),
      },
    }),
    async ({ name, value, scope, hosts, headers, format, mode }) => {
      const rules = { ...(hosts !== undefined ? { hosts } : {}), ...(headers !== undefined ? { headers } : {}), ...(format !== undefined ? { format } : {}), ...(mode !== undefined ? { exposure: mode } : {}) };
      const target = scopeOf(scope, "personal");
      try {
        if (target === "organization") {
          const refusal = await requireOrgAdmin();
          if (refusal) return text(refusal);
          const vars = patchOrgEnv({ set: { name, value, ...rules }, actor: createdBy });
          await auditSecret("org_env_set", { scope: "organization", name });
          const saved = vars.find((v) => v.name === String(name || "").trim().toUpperCase());
          return text(`✅ Saved the organization secret \`${saved?.name || name}\`${protectionNote(saved)}. Every conversation's next run receives it.${DELETE_MSG_WARNING}`);
        }
        if (target !== "personal") return text(`\`set_secret\` writes the personal or organization scope; a conversation's own secrets are set in its Secrets modal or the admin UI.`);
        const refusal = requireSelf();
        if (refusal) return text(refusal);
        const vars = await patchUserEnv(createdBy, { set: { name, value, ...rules } });
        await auditSecret("user_env_set", { scope: "personal", name });
        const saved = vars.find((v) => v.name === String(name || "").trim().toUpperCase());
        return text(`✅ Saved your personal secret \`${saved?.name || name}\`${protectionNote(saved)}. It'll be injected into runs you author.${DELETE_MSG_WARNING}`);
      } catch (e) {
        return text(`❌ ${e.message}`);
      }
    }
  );

  server.registerTool(
    "remove_secret",
    audience("everyone", {
      description: "Remove an environment secret by name. `scope`: `personal` (default) = YOUR OWN; `organization` (ADMINS) = the organization-wide one — every conversation stops receiving it.",
      inputSchema: { name: z.string(), scope: z.enum(["personal", "organization", "my", "org"]).optional() },
    }),
    async ({ name, scope }) => {
      const target = scopeOf(scope, "personal");
      const shown = String(name || "").trim().toUpperCase();
      try {
        if (target === "organization") {
          const refusal = await requireOrgAdmin();
          if (refusal) return text(refusal);
          patchOrgEnv({ remove: name, actor: createdBy });
          await auditSecret("org_env_removed", { scope: "organization", name });
          return text(`🗑️ Removed the organization secret \`${shown}\`.`);
        }
        if (target !== "personal") return text(`\`remove_secret\` removes a personal or organization secret; a conversation's own are managed in its Secrets modal or the admin UI.`);
        const refusal = requireSelf();
        if (refusal) return text(refusal);
        await patchUserEnv(createdBy, { remove: name });
        await auditSecret("user_env_removed", { scope: "personal", name });
        return text(`🗑️ Removed your personal secret \`${shown}\`.`);
      } catch (e) {
        return text(`❌ ${e.message}`);
      }
    }
  );

  // ── Hidden or readable, and approved servers (egress/catalog-rules.js secretExposure) ─────────
  // A secret with no known destination is HIDDEN by default (a placeholder; its first use on each
  // new server asks an admin) unless its name or value shows it is used outside HTTPS (READABLE).
  const scopeTarget = async (scope) => {
    const wanted = scopeOf(scope, "personal");
    if (wanted === "organization") {
      const refusal = await requireOrgAdmin();
      return refusal ? { refusal } : { scope: "organization" };
    }
    if (wanted === "personal") {
      const refusal = requireSelf();
      return refusal ? { refusal } : { scope: "personal", userId: createdBy };
    }
    if (wanted === "conversation") {
      if (!slug || typeof requireManage !== "function" || !(await requireManage())) return { refusal: "Only this conversation's managers (or an admin) can change its secrets." };
      return { scope: "channel", slug };
    }
    return { refusal: `Unknown scope \`${scope}\`. Use one of: ${SCOPES.join(", ")}.` };
  };

  server.registerTool(
    "set_secret_mode",
    audience("everyone", {
      description:
        "Choose whether a secret is HIDDEN or READABLE in containers. hidden = containers get a placeholder the " +
        "gateway's egress proxy swaps for the real value in HTTPS requests (on its known servers, or on servers an " +
        "admin approves the first time it is used there); readable = containers get the raw value — needed when it is " +
        "used outside an HTTPS request (a mail or database password, a connection string, a signing key). auto = let " +
        "the gateway decide from the name and value (the default). `scope`: personal (yours, default), organization " +
        "(admins) or conversation (this conversation's managers). The value is not touched.",
      inputSchema: { name: z.string(), mode: z.enum(["hidden", "readable", "auto"]), scope: z.enum(["personal", "organization", "conversation", "my", "org", "channel"]).optional() },
    }),
    async ({ name, mode, scope }) => {
      const target = await scopeTarget(scope);
      if (target.refusal) return text(target.refusal);
      try {
        const row = await patchSecretEntry({ ...target, name, exposure: mode });
        await auditSecret("secret_mode_set", { scope: target.scope, name, exposure: mode });
        const runtime = getContainerRuntime();
        return text(`✅ \`${row?.name || name}\` is now ${row?.exposure === "hidden" ? "hidden" : "readable"}${mode === "auto" ? " (decided automatically)" : ""}${egressNote(row || {}, { bridge: runtime.egressMode === "bridge", strict: runtime.egressSecretsStrict !== false })}. A process that already started keeps its environment; the next one gets the change.`);
      } catch (e) {
        return text(`❌ ${e.message}`);
      }
    }
  );

  server.registerTool(
    "allow_secret_host",
    audience("everyone", {
      description:
        "Approve a server for a HIDDEN secret without waiting for its first-use card — for work that posted no card " +
        "(an SSH session or a background job with no chat thread): run it from this conversation's chat. The request " +
        "is saved as a durable card the secret's tier approves (an admin for the organization's, anyone working here " +
        "for this conversation's, you for your own). After approval the egress proxy swaps the secret's placeholder " +
        "for the real value on that exact host. A single host name, never a wildcard; model APIs are refused. " +
        "`scope`: organization (admins), personal (yours) or conversation (anyone working here).",
      inputSchema: { name: z.string(), host: z.string(), scope: z.enum(["personal", "organization", "conversation", "my", "org", "channel"]).optional() },
    }),
    async ({ name, host, scope }) => {
      // Who may ASK follows the secret's scope, like the first-use card's tier
      // (gateway/secret-host-approvals.js secretHostTier): the organization's needs an admin, a
      // conversation's anyone working in it, a personal one its owner.
      const wantedScope = scopeOf(scope, "personal");
      let target;
      if (wantedScope === "conversation") {
        const here = typeof ctx.requireChannelAccess === "function" ? await ctx.requireChannelAccess() : await requireManage();
        if (!slug || !here) return text("Only someone working in this conversation (or an admin) can approve where its secret may be sent.");
        target = { scope: "channel", slug };
      } else {
        target = await scopeTarget(scope);
        if (target.refusal) return text(target.refusal);
      }
      const wanted = normalizeRuleHost(host);
      let modelHosts = engineHostsFor();
      try { modelHosts = (await import("../../gateway/egress/service.js")).modelApiHosts(); } catch { /* the fixed engine list */ }
      if (modelHosts.some((pattern) => hostMatches(pattern, wanted))) return text(`❌ ${wanted} is a model API: a secret is never swapped there.`);
      try {
        const row = await patchSecretEntry({ ...target, name, addApprovedHost: wanted });
        await auditSecret("secret_host_approved", { scope: target.scope, name, host: wanted });
        if (row && !row.approval) return text(`ℹ️ Recorded, but \`${row.name}\` is not a hidden-with-approval secret${egressNote(row)} — its known or declared servers decide where it is swapped.`);
        return text(`✅ \`${row?.name || name}\` may now be used on ${wanted}${egressNote(row || {})}.`);
      } catch (e) {
        return text(`❌ ${e.message}`);
      }
    }
  );
}
