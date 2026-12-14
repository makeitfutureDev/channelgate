// Environment secrets for the gateway control MCP server: the handlers of the credential tools'
// `secret` type (./credentials.ts) — one listing across all three scopes, one setter and remover
// for the two scopes that have no channel to hang a modal off (a personal secret is set from the
// author's DM, an organization one belongs to the deployment), and `change_credential`'s hidden or
// readable choice and approved servers. The older tools (list_secrets, set_secret, remove_secret,
// set_secret_mode, allow_secret_host) are retired names (../tool-names.ts).
//
// The author's own preferences and personal Composio key are settings of the settings layer,
// changed through `change_setting` (./settings.ts); the older tools that set them are retired
// names (../tool-names.ts).
//
// The channel's own secrets are WRITTEN where they were: the chat system's Secrets form and the admin UI.
import { z } from "zod";
import { listOrgEnv, listUserEnv, patchOrgEnv, patchSecretEntry, patchUserEnv } from "../../config/scoped-env.js";
import { engineHostsFor } from "../../gateway/egress/engine-hosts.js";
import { hostMatches } from "../../gateway/egress/rules.js";
import { normalizeRuleHost } from "../../gateway/egress/catalog-rules.js";
import { EXPOSURE_LABELS, exposureLabel } from "../../gateway/egress/exposure-label.ts";
import { listChannelEnv, normalizeEnvName } from "../../config/channel-env.js";
import { logEvent } from "../../util/logger.js";
import { setterMention } from "../../config/setter-identity.ts";
import { getComposioMode, getContainerRuntime } from "../../config/settings.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from "../../platforms/registry.js";
import { ownsDirectMessage } from "../../gateway/modes.js";

// A person's Composio key is their own identity on every chat system (the settings layer's
// `personal.composioToken`), and the layer takes it only where nobody else sees it. Saved as a
// personal secret from a shared conversation it would be that same key, typed in front of
// everyone and stored under another name, so `add_credential` refuses it there in the layer's
// words. In the person's own direct message a secret of that name is theirs to keep.
const COMPOSIO_KEY_NAME = /COMPOSIO/;
const COMPOSIO_KEY_NOT_HERE =
  "A Composio key is saved only where nobody else sees it, and this conversation is shared: nothing was saved. " +
  "Send it in your direct message with me (I save it there with `change_setting`, `personal.composioToken`), " +
  "or enter it in your private settings (your Activity page → Settings → Connections).";
// Where Composio runs in SDK mode nobody has a personal key (the settings layer refuses one there
// too, settings/personal.ts COMPOSIO_SDK_REFUSAL), so the refusal must not send the person to
// their direct message with it (QA-0925).
const COMPOSIO_KEY_NOT_USED =
  "Nothing was saved. Composio runs in SDK mode on this gateway: your Composio session is created " +
  "automatically and there is no personal Composio key to save, here or in a direct message.";

// Masked, never valued — the same write-only shape every other secret surface returns.
// The egress proxy's view of one secret (config/channel-env.js listEnvVars): protected = a proxy-mode
// container receives a placeholder swapped only on these hosts; unprotected = the raw value.
// The pinned-or-by-kind label is exposureLabel's (egress/exposure-label.ts), the same words the
// per-attempt credential note gives each name.
function egressNote(v, { bridge = false, strict = false } = {}) {
  const label = exposureLabel(v);
  if (v.approval === true) {
    const hosts = (v.hosts || []).join(", ");
    return ` — hidden (placeholder); approved servers: ${hosts || "none yet — the first use on a server asks an admin"} [${label}]`;
  }
  if (v.protected === true) return ` — protected via egress proxy (${(v.hosts || []).join(", ")})`;
  if (v.protected === false) {
    // A kind's automatic choice is not a pin: under strict mode only a PINNED readable secret
    // reaches a container (egress/grants.js), so the two are told apart in every listing.
    const pinned = label === EXPOSURE_LABELS.pinnedReadable;
    const withheld = strict && !bridge && !pinned;
    return ` — readable (${withheld ? "withheld by strict mode" : "raw"}) [${label}${pinned ? "" : `: used outside HTTPS${withheld ? "; pinning it readable with change_credential injects it" : ""}`}]`;
  }
  return "";
}

function protectionNote(saved) {
  if (!saved) return "";
  if (saved.approval) return ` (hidden: containers get a placeholder; its first use on each new server asks an admin${saved.hosts.length ? ` — approved so far: ${saved.hosts.join(", ")}` : ""})`;
  return saved.protected ? ` (protected via egress proxy on ${saved.hosts.join(", ")})` : " (readable: containers receive the raw value, because it looks like a password, connection string or signing key — change_credential (type secret, mode hidden) if it is a web API token)";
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
  return `\n\n**Finding:** ${names.length} secret${names.length === 1 ? " is" : "s are"} READABLE — ${list}: ${effect}. For a mail or database password, a connection string or a signing key that needs the real value, explicitly choose readable with \`change_credential\` (type \`secret\`, mode \`readable\`); for a web API token, mode \`hidden\` gives containers a placeholder instead.${explicit}`;
}

function renderVars(vars, empty, runtime = {}) {
  if (!vars.length) return empty;
  return vars
    .map((v) => `• \`${v.name}\`${v.last4 ? ` (…${v.last4})` : ""}${v.provider && v.provider !== "local" ? ` via ${v.provider}` : ""}${setterMention(v.setBy) ? ` — set by ${setterMention(v.setBy)}` : ""}${egressNote(v, runtime)}${v.resolvable === false ? " ⚠️ unresolvable provider" : ""}`)
    .join("\n");
}


// The `secret` type's own arguments per credential tool (checked strictly by ./credentials.ts) and
// its description lines. Every boundary each older tool stated is stated here.
const SECRET_SCOPE = z.enum(["personal", "organization", "my", "org"]);
const SECRET_ANY_SCOPE = z.enum(["personal", "organization", "conversation", "my", "org", "channel"]);
export const SECRET_FIELDS = Object.freeze({
  list: { scope: z.enum(["all", "organization", "personal", "conversation", "org", "channel", "my"]).optional() },
  add: {
    name: z.string(),
    value: z.string(),
    scope: SECRET_SCOPE.optional(),
    hosts: z.array(z.string()).max(16).optional(),
    mode: z.enum(["auto", "hidden", "readable"]).optional(),
    headers: z.array(z.string()).max(8).optional(),
    format: z.enum(["bearer", "raw", "basic-password", "basic-user"]).optional(),
  },
  remove: { name: z.string(), scope: SECRET_SCOPE.optional() },
  change: { name: z.string(), scope: SECRET_ANY_SCOPE.optional(), mode: z.enum(["hidden", "readable", "auto"]).optional(), allow_host: z.string().optional() },
});

export const SECRET_LINES = Object.freeze({
  list:
    "the environment secrets a run in this conversation receives — NAMES only, with the " +
    "provider, a masked tail and who set them; values are never returned by anything. `scope` " +
    "filters: `organization` (shared by every conversation), `personal` (yours, injected only " +
    "into runs you author), `conversation` (this conversation's own), or `all` (default). Live: " +
    "a secret added a moment ago is listed at once, even though a process that already started " +
    "keeps the environment it started with. Ends with a Finding naming every secret containers receive readable.",
  add:
    "Set an environment secret (`name`, `value`). `scope`: `personal` (default) = YOUR OWN, injected into every " +
    "run you author in any conversation and never into anyone else's; `organization` (ADMINS) = " +
    "shared by EVERY conversation's runs — for a credential the whole deployment uses, not one " +
    "team's account. A conversation's own secret of the same name still wins there. Write-only: " +
    "nothing can read the value back. IMPORTANT: send it in a DM with the bot, never in a shared " +
    "channel, and DELETE the message containing it immediately after. A person's Composio key is " +
    "never saved here from a shared conversation (it is `change_setting` with `personal.composioToken` in their DM). A conversation's own " +
    "secrets are set in its Secrets modal or the admin UI, not here. Optional `hosts` (with " +
    "`headers`, `format`) declares where the gateway's egress proxy may use it: a container then " +
    "holds only a placeholder, swapped for the real value on those hosts alone. Well-known names " +
    "(GitHub, Vercel, Supabase, Make, Composio tokens) are protected without it. Never declare a " +
    "multi-tenant suffix such as *.vercel.app or *.github.io — it covers other customers' sites. " +
    "Optional `mode`: auto (default) / hidden / readable — how containers receive it; hidden without " +
    "`hosts` stays readable if the name or value shows it is used outside HTTPS (SMTP, database, " +
    "signing key). Left out on an update, the stored choice is kept.",
  remove: "Remove an environment secret by `name`. `scope`: `personal` (default) = YOUR OWN; `organization` (ADMINS) = the organization-wide one — every conversation stops receiving it.",
  change:
    "Give exactly one of `mode` or `allow_host` with the secret's `name`. " +
    "`mode`: choose whether a secret is HIDDEN or READABLE in containers. hidden = containers get a placeholder the " +
    "gateway's egress proxy swaps for the real value in HTTPS requests (on its known servers, or on servers an " +
    "admin approves the first time it is used there); readable = containers get the raw value — needed when it is " +
    "used outside an HTTPS request (a mail or database password, a connection string, a signing key). auto = let " +
    "the gateway decide from the name and value (the default). Making one readable needs a human Approve click; " +
    "the value is not touched. A secret that is readable or hidden only BY ITS KIND (listed \"by kind (not pinned)\") is " +
    "not pinned, and the pin is a different state: under strict mode an automatically readable secret is withheld from " +
    "containers and only a pinned readable one receives the raw value. So a request to make a secret readable or hidden " +
    "is ALWAYS carried out with this call, even when it already looks that way by its kind — never answered with \"already " +
    "readable, nothing to change\" and never answered from the credential note of this attempt. The same holds for approving " +
    "a server: an `allow_host` request is carried out with this call, never answered \"already approved\" from that note. " +
    "`allow_host`: approve a server for a HIDDEN secret without waiting for its first-use card — for work that posted no card " +
    "(an SSH session or a background job with no chat thread): run it from this conversation's chat. The request " +
    "is saved as a durable card the secret's tier approves (an admin for the organization's, anyone working here " +
    "for this conversation's, you for your own). After approval the egress proxy swaps the secret's placeholder " +
    "for the real value on that exact host. A single host name, never a wildcard; model APIs are refused. " +
    "`scope`: personal (yours, default), organization (admins) or conversation (this conversation's managers choose " +
    "its `mode`; anyone working here may ask for an `allow_host`).",
});

// The `add` line as a run is told it. Where Composio runs in SDK mode nobody has a personal key,
// so the line must not send a person to their direct message with one (QA-0925: an agent that
// answered from the description alone gave that advice). The stored line is unchanged otherwise.
const ADD_COMPOSIO_PERSONAL = "A person's Composio key is never saved here from a shared conversation (it is `change_setting` with `personal.composioToken` in their DM). ";
const ADD_COMPOSIO_SDK = "A Composio key is never saved here: Composio runs in SDK mode on this gateway and nobody has a personal key, so never tell a person to send one, in a direct message or anywhere else. ";
export function secretAddLine() {
  return getComposioMode() === "sdk" ? SECRET_LINES.add.replace(ADD_COMPOSIO_PERSONAL, ADD_COMPOSIO_SDK) : SECRET_LINES.add;
}

/**
 * The `secret` type's handlers (./credentials.ts): list, add, remove, and change's `mode` and
 * `allow_host`, each answering for the verified author of the run's signed capability.
 */
export function secretHandlers(ctx) {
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

  // A secret value arrives inside a chat message, so it sits in that history (and search) until
  // the author deletes the message: the saved value is NEVER echoed back and the reply tells the
  // user to delete the source message NOW.
  const chatLabel = platformOr(platformOfConversation(channelId)).label;
  const DELETE_MSG_WARNING =
    `\n⚠️ Now DELETE the ${chatLabel} message that contained the token — it stays readable in ${chatLabel} ` +
    "history (and search) for everyone in this conversation until you do.";

  // ── YOUR OWN environment secrets ──────────────────────────────────────────────
  // Injected as process environment into runs THIS person authored, in every conversation they
  // talk in, and into nobody else's turn in those same conversations. A signed run capability is
  // what names the author, so an unverified principal gets no personal scope at all — the same
  // rule that withholds the personal Composio token.
  const requireSelf = () => (principalTrusted && createdBy ? "" : "No verified user context — personal secrets can only be changed from your own message.");

  // ── Environment secrets: ONE handler per verb, the scope is an argument ──────────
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

  const list = async ({ scope } = {}) => {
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
        : " In a container a protected secret is a placeholder that only works through the gateway's egress proxy on its hosts; an unprotected one is the raw value (set `hosts` with add_credential, type `secret`, to protect it).";
    const unruled = [...effective.values()].filter((v) => v.protected === false);
    const automatic = unruled.filter((v) => v.exposureChoice !== "readable").map((v) => v.name);
    const explicitReadable = unruled.filter((v) => v.exposureChoice === "readable").map((v) => v.name);
    return text(`${sections.join("\n\n")}${unruledFinding(automatic, { bridge, strict, explicitReadable })}\n\n_Most specific wins when names collide: conversation over personal over organization. A process that already started keeps its environment; a new one has these.${egressFootnote}_`);
  };

  const add = async ({ name, value, scope, hosts, headers, format, mode }) => {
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
      if (target !== "personal") return text(`\`add_credential\` with type \`secret\` writes the personal or organization scope; a conversation's own secrets are set in its Secrets modal or the admin UI.`);
      const refusal = requireSelf();
      if (refusal) return text(refusal);
      if (COMPOSIO_KEY_NAME.test(String(name || "").toUpperCase()) && !ownsDirectMessage((await loadMeta?.()) || {}, createdBy)) {
        return text(`${getComposioMode() === "sdk" ? COMPOSIO_KEY_NOT_USED : COMPOSIO_KEY_NOT_HERE}${DELETE_MSG_WARNING}`);
      }
      const vars = await patchUserEnv(createdBy, { set: { name, value, ...rules } });
      await auditSecret("user_env_set", { scope: "personal", name });
      const saved = vars.find((v) => v.name === String(name || "").trim().toUpperCase());
      return text(`✅ Saved your personal secret \`${saved?.name || name}\`${protectionNote(saved)}. It'll be injected into runs you author.${DELETE_MSG_WARNING}`);
    } catch (e) {
      return text(`❌ ${e.message}`);
    }
  };

  const remove = async ({ name, scope }) => {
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
      if (target !== "personal") return text(`\`remove_credential\` with type \`secret\` removes a personal or organization secret; a conversation's own are managed in its Secrets modal or the admin UI.`);
      const refusal = requireSelf();
      if (refusal) return text(refusal);
      await patchUserEnv(createdBy, { remove: name });
      await auditSecret("user_env_removed", { scope: "personal", name });
      return text(`🗑️ Removed your personal secret \`${shown}\`.`);
    } catch (e) {
      return text(`❌ ${e.message}`);
    }
  };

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

  const setMode = async ({ name, mode, scope }) => {
    const target = await scopeTarget(scope);
    if (target.refusal) return text(target.refusal);
    try {
      const row = await patchSecretEntry({ ...target, name, exposure: mode });
      await auditSecret("secret_mode_set", { scope: target.scope, name, exposure: mode });
      const runtime = getContainerRuntime();
      const note = egressNote(row || {}, { bridge: runtime.egressMode === "bridge", strict: runtime.egressSecretsStrict !== false });
      // Hidden was chosen and stored, but a secret used outside HTTPS stays readable whatever is
      // chosen (egress/catalog-rules.js secretExposure, reason "kind"). Saying "is now readable"
      // with a tick would report the opposite of what was asked as done.
      if (mode === "hidden" && row?.exposure !== "hidden") {
        return text(`⚠️ \`${row?.name || name}\` is NOT hidden: your choice is stored, but it stays readable${row?.exposureReason ? ` (${row.exposureReason})` : ""}${note}. Nothing changed for running or new processes.`);
      }
      return text(`✅ \`${row?.name || name}\` is now ${row?.exposure === "hidden" ? "hidden" : "readable"}${mode === "auto" ? " (decided automatically)" : ""}${note}. A process that already started keeps its environment; the next one gets the change.`);
    } catch (e) {
      return text(`❌ ${e.message}`);
    }
  };

  const allowHost = async ({ name, host, scope }) => {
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
  };

  return { list, add, remove, mode: setMode, allowHost };
}
