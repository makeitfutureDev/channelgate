// The Composio script relay: lets code running in a channel container (a Node script, a saved
// automation, a background job) call Composio tools in SDK mode WITHOUT any Composio key in the
// container. The daemon holds the organization SDK key and executes each call itself, as a user id
// the run's signed capability fixes:
//   identity "user"  → the message author's SDK identity (only for a trusted principal)
//   identity "agent" → this conversation's SDK identity
//   userId "<any>"   → any user id in the organization project — ONLY while the capability's author
//                      is a current admin AND the channel is in Admin mode (both re-read live on
//                      every request, never taken from the token).
//   member "<gateway user id>" → that person's own Composio identity, READ ONLY — ONLY while the
//                      capability's author is a trusted principal, its SIGNED origin is one a
//                      department read may come from (origins.ts `departmentReads`: the person's
//                      own chat turn, its restart recovery, their own schedule or background
//                      agent), the author's own work is live in this conversation and nobody
//                      else's is, and the author manages a department that person is in
//                      (departmentAuthority, re-read live on every request and again right before
//                      the call). The owner's exception (2026-12-12) to "Composio
//                      identities stay distinct": app tools that the connector marks read only and
//                      whose name names no write (composio-read-only.ts; the name check is a second
//                      filter, not a guarantee), executed at the version that was classified, no
//                      chosen version, no meta tool, no membership change, never file staging.
//                      Members are not told; every use is audited BEFORE it runs and is refused
//                      when that row cannot be written (`department_account_read`; the outcome is
//                      `composio_exec`), and refused attempts are audited, throttled per
//                      capability and reason (`department_account_refused`).
// Every request re-verifies the capability (signature, expiry, liveness), the Composio mode, the
// organization's allowed-apps policy, that the chosen connected account belongs to that user id,
// and routes chat membership changes (the Slack, Microsoft Teams and Google Chat toolkits) through
// the same one-use approval card as the MCP tools.
// A personal identity (the author's own, or another person's for an admin) is refused while a
// DIFFERENT person has live work in the channel: the container is shared, and its grant file must
// not become anyone else's way into those accounts.
//
// Wire protocol (after the socket hello, see socket-server.js), newline-delimited JSON:
//   → {"id":1,"op":"whoami"}
//   → {"id":2,"op":"accounts","identity":"user"|"agent"|undefined,"userId":"…","toolkit":"gmail"}
//   → {"id":3,"op":"users","toolkit":"gmail"}                     (admin in an Admin channel only)
//   → {"id":4,"op":"schema","tool":"GMAIL_FETCH_EMAILS"}
//   → {"id":5,"op":"execute","identity":"user","tool":"GMAIL_FETCH_EMAILS","arguments":{…},
//      "account":"ca_…","version":"20250909_00"}
//   → {"id":6,"op":"departments"}                    (the departments the author manages, their people)
//   → {"id":7,"op":"execute","member":"U123","tool":"GMAIL_FETCH_EMAILS","arguments":{…}}  (read only)
//   ← {"id":…,"ok":true,"result":…}  |  {"id":…,"ok":false,"error":"…"}
import { Composio } from "@composio/core";
import { getComposioMode, getComposioSdkApiKey, getComposioSdkPolicy } from "../config/settings.js";
import { normalizeComposioSdkPolicy } from "../config/composio-sdk-policy.js";
import { getChannelMeta, isAdmin } from "../config/store.js";
import { requireComposioSdkEntitlement } from "../ee/composio-entitlement.js";
import { otherOwnerActive } from "../gateway/egress/liveness.js";
import { composioApprovalRequest } from "./composio-approval.js";
import { logEvent, logEventStrict } from "../util/logger.js";
import { isOwnerLive } from "../gateway/egress/liveness.js";
import { isDepartmentReadOrigin } from "../gateway/origins.ts";
import { composioIdentity } from "../ee/composio-sessions.js";
import { composioSubject, composioWorkspaceFromRun, composioWorkspaceKind } from "../gateway/composio-workspace.js";
import { departmentAuthority, getDepartment, managedDepartments } from "../gateway/departments.ts";
import { personIdentities } from "../gateway/person-identities.ts";
import { departmentReadVerdict } from "./composio-read-only.ts";

export const COMPOSIO_EXEC_SERVICE = "composio-exec";
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 8;
const USER_ID_RE = /^[\x21-\x7e]{1,400}$/;
const SLUG_RE = /^[A-Z0-9][A-Z0-9_]{1,127}$/;
const TOOLKIT_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

// `reason` is a short refusal class for the audit row of a department attempt (never the words).
export class RelayError extends Error {
  constructor(message, reason = "") {
    super(message);
    this.reason = reason;
  }
}
const fail = (message, reason = "") => { throw new RelayError(message, reason); };

const OTHER_ACTIVE = "Someone else's work is running in this conversation right now (another person's, or a run nobody owns); personal Composio identities pause until it ends. Retry later.";
const UNTRUSTED_DEPARTMENT = "A department's connected accounts are available only to a run its manager started (a message, or their own schedule or background agent); this run's author is not a verified person.";
const NO_MEMBER_IDENTITY = "This person's Composio identity cannot be formed, so their connected accounts cannot be reached.";
const ORIGIN_REFUSED = "A department's connected accounts can be read only from the manager's own message, its rerun after a restart, or the manager's own schedule or background agent — not from the run API, another agent, a request sent through a voice call or another conversation, or an automatic turn.";
const OWNER_NOT_LIVE = "A department's connected accounts can be read only while the manager's own turn, schedule or background agent is running in this conversation; this grant has outlived it.";
const AUDIT_FAILED = "Not executed: the audit log could not record this read, and a department member's account is never read unrecorded.";
// The shape a gateway user id takes on every chat system (a Slack id, `29:…`, `users/…`, an
// e-mail address): printable, no spaces, bounded. Anything else is refused before it is looked up
// and is never written into an audit row as given.
const MEMBER_RE = /^[A-Za-z0-9][A-Za-z0-9:@._\/+-]{0,199}$/;

// Refusal rows of department attempts, throttled per (capability, reason): a script retrying in
// a loop writes one row a minute per reason, as the idle-capability log does
// (gateway/capability-liveness.js). Uses are never throttled.
const refusalLogged = new Map();
const REFUSAL_LOG_EVERY_MS = 60_000;
export function __resetDepartmentRefusalLog() { refusalLogged.clear(); }

let cachedKey = "";
let cachedClient = null;
function productionClient() {
  const apiKey = getComposioSdkApiKey();
  if (!apiKey) fail("Composio SDK mode has no organization API key configured.");
  if (!cachedClient || apiKey !== cachedKey) {
    cachedKey = apiKey;
    cachedClient = new Composio({ apiKey });
  }
  return cachedClient;
}

// Only these connected-account fields ever leave the daemon: an account record also carries the
// connection's auth state (access/refresh tokens), which must never reach a container.
export function safeAccount(item = {}) {
  return {
    id: String(item.id || ""),
    toolkit: String(item.toolkit?.slug || item.toolkitSlug || ""),
    status: String(item.status || ""),
    userId: String(item.userId ?? item.user_id ?? ""),
    ...(item.alias || item.wordId || item.word_id ? { alias: String(item.alias || item.wordId || item.word_id) } : {}),
    ...(item.createdAt || item.created_at ? { createdAt: String(item.createdAt || item.created_at) } : {}),
    ...(item.isDisabled === true || item.is_disabled === true ? { disabled: true } : {}),
  };
}

// One page of connected accounts, each reduced to its safe fields (`safeAccount`), WITH the Composio
// user id that owns it. `@composio/core`'s `connectedAccounts.list` checks every item against a
// schema that has no `user_id` field and drops it, so an organization-wide listing would name no
// owner and an admin could not pass the `userId` that reaches that person's account. The SDK's own
// API client (`getClient()`, the same key and endpoint) returns the API's item unchanged; the
// typed list stays the fallback for a client that has no raw API.
export async function listAccountsPage(sdk, { userId = "", toolkit = "", cursor = "" } = {}) {
  const api = typeof sdk?.getClient === "function" ? sdk.getClient() : null;
  const response = typeof api?.connectedAccounts?.list === "function"
    ? await api.connectedAccounts.list({ ...(userId ? { user_ids: [userId] } : {}), ...(toolkit ? { toolkit_slugs: [toolkit] } : {}), ...(cursor ? { cursor } : {}) })
    : await sdk.connectedAccounts.list({ ...(userId ? { userIds: [userId] } : {}), ...(toolkit ? { toolkitSlugs: [toolkit] } : {}), ...(cursor ? { cursor } : {}) });
  return {
    items: (response?.items || []).map(safeAccount),
    cursor: String(response?.next_cursor || response?.nextCursor || ""),
  };
}

const grantIds = (claims) => {
  const out = {};
  for (const grant of claims?.composioSessions || []) {
    if (typeof grant?.id !== "string" || !grant.id) continue;
    if (grant.kind === "user" && claims.principalTrusted === true) out.user = grant.id;
    if (grant.kind === "channel") out.agent = grant.id;
  }
  return out;
};

/**
 * The relay's request handler, independent of the socket (tests drive it directly).
 * `verify()` returns the live capability check; `client()` the Composio SDK client; `requestApproval`
 * posts the one-use membership approval card.
 */
export function createComposioExecHandler({
  verify,
  client = productionClient,
  requestApproval = async () => ({ allow: false }),
  mode = getComposioMode,
  policy = () => normalizeComposioSdkPolicy(getComposioSdkPolicy()),
  entitlement = requireComposioSdkEntitlement,
  loadMeta = getChannelMeta,
  loadIsAdmin = isAdmin,
  otherPersonActive = otherOwnerActive,
  log = logEvent,
  // The audit write a department read waits for; it throws when the row cannot be stored.
  logStrict = logEventStrict,
  // Is the capability's author's own work (turn, job, SSH session) live in the conversation?
  ownerLive = isOwnerLive,
  now = Date.now,
  // Departments (live on every call): who manages whom, the departments a person manages, one
  // department's people, a person's accounts (the asked one first, then linked ones), and the
  // Composio subject of a person's account.
  loadDepartmentAuthority = departmentAuthority,
  loadManagedDepartments = managedDepartments,
  loadDepartment = getDepartment,
  loadPersonAccounts = async (userId) => (await personIdentities(userId)).map((identity) => identity.userId),
  loadSubject = composioSubject,
} = {}) {
  const toolkitBySlug = new Map();

  function verified() {
    const checked = verify();
    if (!checked?.ok) fail("This script's Composio grant is no longer active (its turn has ended). Re-run the script from a new turn.", "grant-inactive");
    return checked.claims;
  }

  function modeAllowed() {
    if (mode() !== "sdk") fail("The Composio script relay is available only when the gateway runs Composio in SDK mode.", "not-sdk-mode");
    try {
      entitlement();
    } catch (error) {
      throw Object.assign(error, { reason: "no-entitlement" });
    }
  }

  function claimsNow() {
    const claims = verified();
    modeAllowed();
    return claims;
  }

  const audit = (event, claims, fields) => Promise.resolve(log(event, { channel: claims.channelId, slug: claims.slug, author: claims.authorId, ...fields })).catch(() => {});
  // The row a department read is recorded by, written BEFORE the read: no row, no read.
  async function auditFirst(claims, fields) {
    try {
      await logStrict("department_account_read", { channel: claims.channelId, slug: claims.slug, author: claims.authorId, ...fields });
    } catch {
      fail(AUDIT_FAILED, "audit-failed");
    }
  }

  // Who may use the department path at all, before anyone's standing is looked up: a verified
  // person, from an origin a department read may come from, while their own work is live here and
  // no one else's is. Read on every request.
  function departmentCaller(claims) {
    if (claims.principalTrusted !== true) fail(UNTRUSTED_DEPARTMENT, "untrusted");
    if (!isDepartmentReadOrigin(claims.origin)) fail(ORIGIN_REFUSED, "origin");
    if (!ownerLive(claims.channelId, claims.authorId)) fail(OWNER_NOT_LIVE, "owner-not-live");
    if (otherPersonActive(claims.channelId, claims.authorId)) fail(OTHER_ACTIVE, "other-active");
  }

  // A department member's Composio identity id, named in the workspace their account's chat system
  // names identities in. A workspace only a run can supply (a Slack team) is taken from the signed
  // capability, and only when the member's account is on the same kind of workspace as this
  // conversation; otherwise it cannot be formed here and the request is refused, never guessed from
  // a deployment default. A workspace the gateway's settings hold (a Teams tenant, a Google Chat
  // project) is the same for every conversation.
  async function memberIdentity(claims, member) {
    const signed = typeof claims.composioWorkspace === "string" ? claims.composioWorkspace : "";
    const kind = composioWorkspaceKind({ kind: "user", id: member });
    const sameKind = kind !== "" && kind === composioWorkspaceKind({ kind: "channel", id: claims.channelId });
    if (composioWorkspaceFromRun({ kind: "user", id: member }) && !(sameKind && signed)) {
      return { id: "", missing: `${member}'s Composio identity cannot be formed in this conversation: their account is on a chat system workspace this run does not know. Ask from a conversation on that chat system.` };
    }
    let subject;
    try {
      subject = await loadSubject({ kind: "user", id: member, slackTeamId: sameKind ? signed : "" });
    } catch {
      subject = null;
    }
    if (!subject?.id || subject.missing) return { id: "", missing: subject?.missing ? `${NO_MEMBER_IDENTITY} ${subject.missing}` : NO_MEMBER_IDENTITY };
    try {
      return { id: composioIdentity({ workspaceId: sameKind && signed ? signed : subject.workspaceId, kind: "user", id: subject.id }), missing: "" };
    } catch {
      return { id: "", missing: NO_MEMBER_IDENTITY };
    }
  }

  // `member`: a department manager reading one of the department's people's accounts.
  async function resolveMember(claims, member, trace) {
    if (!MEMBER_RE.test(member)) fail('member must be a person\'s gateway user id (op "departments" lists them).', "invalid-member");
    departmentCaller(claims);
    const own = await loadPersonAccounts(claims.authorId);
    if (member === claims.authorId || own.includes(member)) fail('That is your own account: use identity "user" for your own connections.', "same-person");
    const department = await loadDepartmentAuthority(claims.authorId, member);
    if (!department?.id) fail(`You do not manage a department that ${member} is in right now (or one of you is no longer an approved user), so their connected accounts are not available.`, "not-manager");
    trace.department = department.id;
    const identity = await memberIdentity(claims, member);
    if (!identity.id) fail(identity.missing, "no-identity");
    // Liveness again after every await: what is live may have changed while standing was read.
    departmentCaller(claims);
    return { userId: identity.id, kind: "department", member, department };
  }

  async function adminWide(claims) {
    if (claims.principalTrusted !== true) return false;
    const [admin, meta] = await Promise.all([loadIsAdmin(claims.authorId), loadMeta(claims.slug)]);
    return Boolean(admin) && meta?.adminMode === true;
  }

  // Which Composio user id this request acts as, and why it may.
  async function resolveUser(claims, request, trace = {}) {
    if (request.member !== undefined) {
      if (request.identity !== undefined || request.userId !== undefined) fail("Pass only one of identity, userId or member.", "two-selectors");
      if (typeof request.member !== "string") fail('member must be a person\'s gateway user id (op "departments" lists them).', "invalid-member");
      return resolveMember(claims, request.member, trace);
    }
    const ids = grantIds(claims);
    const identity = request.identity === undefined ? "" : String(request.identity);
    const explicit = request.userId === undefined ? "" : String(request.userId);
    if (identity && explicit) fail("Pass either identity or userId, not both.");
    let userId = "";
    let kind = "";
    if (identity === "user") {
      if (!ids.user) fail("This run has no personal Composio identity (composio-user).");
      userId = ids.user; kind = "user";
    } else if (identity === "agent") {
      if (!ids.agent) fail("This conversation has no shared Composio identity (composio-agent) in this run.");
      userId = ids.agent; kind = "agent";
    } else if (identity) {
      fail('identity must be "user" or "agent".');
    } else if (explicit) {
      if (!USER_ID_RE.test(explicit)) fail("Invalid Composio user id.");
      if (explicit === ids.user) { userId = explicit; kind = "user"; }
      else if (explicit === ids.agent) { userId = explicit; kind = "agent"; }
      else {
        if (!(await adminWide(claims))) fail("Another Composio user id can only be used by an admin, in a channel with Admin mode on.");
        userId = explicit; kind = "admin";
      }
    } else {
      fail('Choose the identity: "user" (the requester) or "agent" (this conversation).');
    }
    // A person's accounts are theirs: never while someone else is working in this container.
    if (kind !== "agent" && otherPersonActive(claims.channelId, claims.authorId)) fail(OTHER_ACTIVE);
    return { userId, kind };
  }

  // `fresh`: skip the per-connection cache (a department read classifies the definition as it is
  // now, and executes exactly that version).
  async function toolkitOf(sdk, slug, { fresh = false } = {}) {
    if (!fresh && toolkitBySlug.has(slug)) return toolkitBySlug.get(slug);
    let tool;
    try {
      tool = await sdk.tools.getRawComposioToolBySlug(slug);
    } catch {
      fail(`Unknown Composio tool ${slug}.`, "unknown-tool");
    }
    const toolkit = String(tool?.toolkit?.slug || "").toLowerCase();
    if (!toolkit) fail(`Composio did not say which app ${slug} belongs to.`, "unknown-tool");
    toolkitBySlug.set(slug, { toolkit, tool });
    return toolkitBySlug.get(slug);
  }

  function assertAppAllowed(toolkit) {
    const { allowedApps } = policy();
    if (allowedApps !== null && !allowedApps.includes(toolkit)) fail(`The app ${toolkit} is not enabled for Composio in this organization.`, "app-not-allowed");
  }

  async function accountsFor(sdk, userId, toolkit = "") {
    const out = [];
    let cursor = "";
    for (let page = 0; page < 20; page += 1) {
      const response = await listAccountsPage(sdk, { userId, toolkit, cursor });
      // Asked for one user id: an account the API returned without its owner is still that user's.
      out.push(...response.items.map((item) => ({ ...item, userId: item.userId || userId })));
      cursor = response.cursor;
      if (!cursor) break;
    }
    return out;
  }

  async function pickAccount(sdk, userId, toolkit, requested) {
    const accounts = (await accountsFor(sdk, userId, toolkit)).filter((a) => a.status === "ACTIVE" && !a.disabled);
    if (requested) {
      if (!ACCOUNT_RE.test(requested)) fail("Invalid connected account id.", "account");
      const match = accounts.find((a) => a.id === requested || a.alias === requested);
      if (!match) fail(`Connected account ${requested} is not an active ${toolkit} account of this identity.`, "account");
      return match.id;
    }
    if (!accounts.length) fail(`This identity has no active ${toolkit} connection.`, "account");
    if (accounts.length > 1) fail(`This identity has ${accounts.length} active ${toolkit} accounts: pass "account" (${accounts.map((a) => a.alias || a.id).join(", ")}).`, "account");
    return accounts[0].id;
  }

  const ops = {
    async whoami(claims) {
      const ids = grantIds(claims);
      return { mode: "sdk", ...(ids.user ? { user: ids.user } : {}), ...(ids.agent ? { agent: ids.agent } : {}), adminWide: await adminWide(claims) };
    },
    async accounts(claims, request, sdk, trace) {
      const who = await resolveUser(claims, request, trace);
      const toolkit = request.toolkit === undefined ? "" : String(request.toolkit).toLowerCase();
      if (toolkit && !TOOLKIT_RE.test(toolkit)) fail("Invalid toolkit slug.", "invalid-request");
      if (who.kind === "department") await auditFirst(claims, { op: "accounts", member: who.member, department: who.department.id, ...(toolkit ? { toolkit } : {}) });
      const accounts = await accountsFor(sdk, who.userId, toolkit);
      return { userId: who.userId, accounts };
    },
    // The departments the requester manages right now, and each one's people with the accounts a
    // `member` request may name (the person's own, then accounts an administrator linked to it).
    // No account data: whether an identity can be formed is worked out from the user records.
    async departments(claims) {
      departmentCaller(claims);
      const managed = await loadManagedDepartments(claims.authorId);
      if (!managed.length) return { departments: [], message: "You do not manage any department right now, so no one else's connected accounts are available to you." };
      const own = new Set([claims.authorId, ...(await loadPersonAccounts(claims.authorId))]);
      const departments = [];
      for (const standing of managed) {
        const department = await loadDepartment(standing.id);
        if (!department) continue;
        const people = [];
        for (const [role, list] of [["manager", department.managers], ["member", department.members]]) {
          for (const person of list || []) {
            const accounts = [];
            for (const id of await loadPersonAccounts(person.id)) {
              if (own.has(id)) { accounts.push({ id, readable: false, why: 'This is you: use identity "user" for your own connections.' }); continue; }
              if (!(await loadDepartmentAuthority(claims.authorId, id))) { accounts.push({ id, readable: false, why: "Not an approved user right now." }); continue; }
              const identity = await memberIdentity(claims, id);
              accounts.push(identity.id ? { id, readable: true } : { id, readable: false, why: identity.missing });
            }
            people.push({ id: person.id, name: person.name, role, accounts });
          }
        }
        departments.push({ id: department.id, name: department.name, people });
      }
      return { departments };
    },
    async users(claims, request, sdk) {
      if (!(await adminWide(claims))) fail("Listing every user's connections is only for an admin, in a channel with Admin mode on.");
      if (otherPersonActive(claims.channelId, claims.authorId)) fail("Someone else's work is running in this conversation right now (another person's, or a run nobody owns); retry when it ends.");
      const toolkit = request.toolkit === undefined ? "" : String(request.toolkit).toLowerCase();
      if (toolkit && !TOOLKIT_RE.test(toolkit)) fail("Invalid toolkit slug.");
      const out = [];
      let cursor = "";
      for (let page = 0; page < 50; page += 1) {
        const response = await listAccountsPage(sdk, { toolkit, cursor });
        out.push(...response.items);
        cursor = response.cursor;
        if (!cursor) break;
      }
      return { accounts: out };
    },
    async schema(claims, request, sdk, trace) {
      const slug = String(request.tool || "");
      if (!SLUG_RE.test(slug) || slug.startsWith("COMPOSIO_")) fail("Pass an app tool slug, e.g. GMAIL_FETCH_EMAILS.", "meta-tool");
      // With `member`, the same live authority as a call: a non-manager learns nothing by asking.
      if (request.member !== undefined) await resolveUser(claims, request, trace);
      const { toolkit, tool } = await toolkitOf(sdk, slug);
      assertAppAllowed(toolkit);
      const verdict = departmentReadVerdict(slug, tool);
      return {
        slug, toolkit, name: tool?.name || "", description: tool?.description || "", inputParameters: tool?.inputParameters ?? tool?.input_parameters ?? null, outputParameters: tool?.outputParameters ?? tool?.output_parameters ?? null, version: tool?.version || "",
        // Whether a department's manager could run it on one of its people's accounts (read only).
        departmentReadable: verdict.ok, ...(verdict.ok ? {} : { departmentRefusal: verdict.message }),
      };
    },
    async execute(claims, request, sdk, trace, { signal = null } = {}) {
      const slug = String(request.tool || "");
      // Meta tools (search, multi-execute, workbench, connection management) stay on the MCP
      // session, where they belong; the relay runs app tools only.
      if (!SLUG_RE.test(slug) || slug.startsWith("COMPOSIO_")) fail("Pass an app tool slug, e.g. GMAIL_FETCH_EMAILS (Composio meta tools are not available to scripts).", "meta-tool");
      const args = request.arguments === undefined ? {} : request.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) fail("arguments must be a JSON object.", "invalid-request");
      const version = request.version === undefined ? "" : String(request.version);
      if (version && !VERSION_RE.test(version)) fail("Invalid toolkit version.", "invalid-request");
      // The read-only check is made on the tool's current definition, so no other version may run.
      if (request.member !== undefined && request.version !== undefined) fail("version cannot be chosen on a department member's account: the read-only check is made on the tool's current definition.", "version");
      const who = await resolveUser(claims, request, trace);
      const { userId, kind } = who;
      const department = kind === "department";
      const { toolkit, tool } = await toolkitOf(sdk, slug, { fresh: department });
      // The version that runs on a member's account is the one just classified, never "latest".
      let classifiedVersion = "";
      if (department) {
        const verdict = departmentReadVerdict(slug, tool);
        if (!verdict.ok) fail(`Not executed: ${verdict.message}`, verdict.reason);
        classifiedVersion = typeof tool?.version === "string" && VERSION_RE.test(tool.version) ? tool.version : "";
        if (!classifiedVersion) fail(`Not executed: Composio did not say which version of ${slug} it describes, so the read-only check cannot be tied to the version that would run.`, "no-version");
      }
      assertAppAllowed(toolkit);
      const connectedAccountId = await pickAccount(sdk, userId, toolkit, request.account === undefined ? "" : String(request.account));
      // A chat toolkit's membership change (join, invite, add, create) needs a one-use human
      // approval, as on MCP: the same table decides (composio-chat-toolkits.ts).
      let asked = null;
      try {
        asked = composioApprovalRequest({ name: slug, arguments: args }, kind === "agent" ? "composio-agent" : kind === "user" ? "composio-user" : `composio ${userId}`);
      } catch (error) {
        fail(`Not executed: ${error.message}.`, "membership");
      }
      // A read never changes membership: on a member's account such a call is refused, never carded.
      if (asked && department) fail("Not executed: a chat membership change never runs on a department member's account (read only).", "membership");
      if (department) {
        // The last word before the call: the grant, the mode and the department, read again now.
        const again = await resolveUser(claimsNow(), request, trace);
        if (again.userId !== userId) fail("This person's Composio identity changed while the call was prepared; retry.", "no-identity");
        await auditFirst(claims, { op: "execute", member: who.member, department: who.department.id, tool: slug, toolkit, account: connectedAccountId, version: classifiedVersion });
      }
      if (asked) {
        // `signal` aborts when the script's connection closes (its turn stopped, its process
        // killed): the daemon then closes the card instead of leaving it clickable.
        const decision = await requestApproval({
          approvalType: "agent", channelId: claims.channelId, slug: claims.slug, authorId: claims.authorId, threadKey: claims.threadKey,
          toolName: "Approve connector access change", toolInput: { details: asked.details }, approveText: "Approve once", denyText: "Deny",
        }, { signal }).catch(() => null);
        if (decision?.allow !== true) fail(`Not executed: ${asked.subject} changes need a one-use human approval, which was not granted.`);
        // A click that landed as the script hung up runs nothing: nobody is left to read the result.
        if (signal?.aborted) fail("Not executed: the script that asked for this change has ended.", "script-ended");
        claimsNow(); // a click is not reusable authority: revocation or expiry while waiting wins
        await resolveUser(claims, request);
      }
      const result = await sdk.tools.execute(slug, {
        userId, connectedAccountId, arguments: args,
        ...(department ? { version: classifiedVersion } : version ? { version } : { dangerouslySkipVersionCheck: true }),
      });
      const ok = result?.successful !== false;
      await audit("composio_exec", claims, { identity: kind, ...(kind === "admin" ? { userId } : {}), ...(department ? { member: who.member, department: who.department.id } : {}), tool: slug, ok });
      return { successful: result?.successful !== false, data: result?.data ?? null, error: result?.error ?? null, userId, account: connectedAccountId };
    },
  };

  const MEMBER_OPS = new Set(["accounts", "schema", "execute"]);
  // A refused department attempt's row: a `member` only when it has a user id's shape (else a
  // fixed marker), the tool only when it has a slug's, and one row per (capability, reason) a
  // minute.
  async function auditRefusal(claims, op, request, trace, reason) {
    const key = `${claims.jti || ""}:${reason}`;
    const at = now();
    if (refusalLogged.has(key) && at - refusalLogged.get(key) <= REFUSAL_LOG_EVERY_MS) return;
    refusalLogged.set(key, at);
    if (refusalLogged.size > 2048) refusalLogged.clear();
    const member = request.member;
    await audit("department_account_refused", claims, {
      op, ...(member !== undefined ? { member: typeof member === "string" && MEMBER_RE.test(member) ? member : "(not a user id)" } : {}),
      ...(trace.department ? { department: trace.department } : {}),
      ...(typeof request.tool === "string" && request.tool ? { tool: SLUG_RE.test(request.tool) ? request.tool : "(not a tool slug)" } : {}),
      reason,
    });
  }

  // `signal`: aborts when the request's connection closes (serveComposioExec).
  return async function handle(request, { signal = null } = {}) {
    const op = typeof request?.op === "string" ? request.op : "";
    if (!Object.hasOwn(ops, op)) fail(`Unknown op "${op.slice(0, 40)}" (whoami, accounts, departments, users, schema, execute).`);
    const claims = verified();
    const trace = {};
    try {
      modeAllowed();
      return await ops[op](claims, request, client(), trace, { signal });
    } catch (error) {
      // A refused or failed department attempt is audited by its reason class: never its words,
      // its arguments or anything a call returned.
      if (op === "departments" || (MEMBER_OPS.has(op) && request.member !== undefined)) {
        await auditRefusal(claims, op, request, trace, error instanceof RelayError ? error.reason || "refused" : (error?.reason || "composio-error"));
      }
      throw error;
    }
  };
}

// Upstream SDK errors can quote request URLs; keep only a bounded first line, and never a header.
function publicError(error) {
  if (error instanceof RelayError) return error.message;
  const text = String(error?.message || "Composio request failed").split("\n")[0].replace(/x-api-key\S*/gi, "").slice(0, 300);
  return `Composio request failed: ${text}`;
}

/** Serve the relay on an accepted socket whose hello has already been verified. */
export function serveComposioExec(socket, rest, options) {
  const handle = createComposioExecHandler(options);
  let buffer = Buffer.alloc(0);
  let inFlight = 0;
  // The relay has no per-request cancel: the connection closing ends every request it carried,
  // which closes any membership card still waiting for a click.
  const connection = new AbortController();
  socket.once("close", () => connection.abort());
  const send = (frame) => {
    let line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > MAX_RESULT_BYTES) line = JSON.stringify({ id: frame.id, ok: false, error: "The result is larger than 16 MB; request fewer records (paginate)." });
    try { socket.write(`${line}\n`); } catch { /* peer gone */ }
  };
  const onLine = (text) => {
    let request;
    try { request = JSON.parse(text); } catch { return send({ id: null, ok: false, error: "Malformed request: send one JSON object per line." }); }
    const id = request && (typeof request.id === "number" || typeof request.id === "string") ? request.id : null;
    if (inFlight >= MAX_IN_FLIGHT) return send({ id, ok: false, error: `At most ${MAX_IN_FLIGHT} requests at once per connection.` });
    inFlight += 1;
    handle(request, { signal: connection.signal })
      .then((result) => send({ id, ok: true, result }))
      .catch((error) => send({ id, ok: false, error: publicError(error) }))
      .finally(() => { inFlight -= 1; });
  };
  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let nl;
    while ((nl = buffer.indexOf(10)) !== -1) {
      const line = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (line) onLine(line);
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = Buffer.alloc(0);
      send({ id: null, ok: false, error: "Request line too large (1 MB max)." });
    }
  };
  socket.on("data", onData);
  if (rest?.length) onData(rest);
  socket.resume?.();
  return handle;
}
