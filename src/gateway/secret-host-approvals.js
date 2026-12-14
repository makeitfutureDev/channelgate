// "May this hidden secret be sent to this server?" — the durable approval a hidden secret with no
// declared destination raises the first time a container presents it to a new server.
//
// Why: a placeholder the proxy swaps on ANY server would let a tricked agent hand the real value to
// whoever it likes. A hidden secret with no known destination (egress/catalog-rules.js, an
// "approval" rule) therefore swaps only on the servers an admin approved, and the first request to
// any other server is refused with a 403 while this card asks. Approving records the server on the
// secret's own entry (approvedHosts), so every later run, schedule and SSH session just works.
//
// A closed, exact action like the channel-instruction approval: the row holds secret, scope, owner
// and host, and a click (even after a restart) executes it. Who may click follows the secret's
// scope (secretHostTier): an admin for the organization's, anyone working in the channel for the
// conversation's, the owner for a personal one — operator decision 2026-10-07, so a member's work
// no longer waits on an admin for a credential that is theirs or their channel's.
import { getChannelEntry, getChannelMeta, isAdminPrincipal, isApproved } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { getSecretEntry, patchSecretEntry } from "../config/scoped-env.js";
import { normalizeEnvName } from "../config/channel-env.js";
import { listPendingApprovalRequests } from "./approval-requests.js";
import { engineHostsFor } from "./egress/engine-hosts.js";
import { hostMatches, normalizeHost } from "./egress/rules.js";
import { isValidRuleHost } from "./egress/catalog-rules.js";
import { approvalTurnIn } from "./egress/liveness.js";
import { getDb, fromJson } from "../db/index.js";
import { runQueue } from "./thread-turn-owner.ts";
import { isRunOrigin } from "./origins.ts";
import { logEvent } from "../util/logger.js";

export const SECRET_HOST_ACTION = "secret_host";

// Stop/clear must retire accepted wakeups even before the inbox can dispatch them (offline or
// capacity-bound). Running handlers are also aborted through the ordinary per-thread queue.
export function cancelSecretHostContinuations(channelId, threadKey = null) {
  const db = getDb();
  const rows = db.prepare("SELECT event_id, data FROM inbound_events WHERE namespace = 'secret-host-continuation' AND conversation_id = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')").all(channelId);
  const threads = new Set();
  for (const row of rows) {
    const action = fromJson(row.data, {});
    if (threadKey && action.threadKey !== threadKey) continue;
    db.prepare("UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = 'secret-host-continuation' AND event_id = ?").run(row.event_id);
    if (action.threadKey) threads.add(action.threadKey);
  }
  return [...threads];
}
// The approval tier a secret's scope carries (mirrored by gateway-server.js secretCardTier).
export function secretHostTier(scope) {
  return scope === "organization" ? "admin" : scope === "personal" ? "owner" : "";
}
const SCOPES = new Set(["organization", "channel", "personal"]);
// One card per secret and server at a time is the approval table's job (a pending row with the same
// action key is reused). This window also keeps a DENIED request, or an agent looping over new
// hosts, from posting again at once; and a channel never holds more than a few pending cards.
const RECENT_MS = 10 * 60_000;
export const MAX_PENDING_PER_CHANNEL = 5;
const recent = new Map();
let requester = null;

// server.js wires the Slack approval surface in: (request) → Promise<{ allow, pending, reason }>.
export function setSecretHostApprovalRequester(fn) {
  requester = typeof fn === "function" ? fn : null;
}

// The engines' APIs and any configured Qwen endpoint (egress/service.js modelApiHosts; lazy — the
// service module is not needed to decide an approval in tests).
async function neverApprovable(host) {
  let hosts = engineHostsFor();
  try { hosts = (await import("./egress/service.js")).modelApiHosts(); } catch { /* the fixed engine list */ }
  return hosts.some((pattern) => hostMatches(pattern, host));
}

function pendingCardsIn(channelId) {
  try {
    return listPendingApprovalRequests(500).filter((row) => row.action?.kind === SECRET_HOST_ACTION && row.channelId === channelId).length;
  } catch {
    return 0;
  }
}

// The origin of the turn a card pauses, as the DAEMON knows it: the run-queue entry that holds
// the turn's thread for its author (every turn on a real thread joins that queue, holding the
// origin its run capability is signed with). Nothing the refused request, the container or a tool
// argument says can set it. "" when the thread's holder is not that turn's (a schedule or
// background agent runs on its own synthetic key, so none is found) — and "" continues as a plain
// `continuation` (secret-host-continuation.js).
function pausedTurnOrigin(slug, turn) {
  try {
    const active = runQueue.snapshot(`${slug}::${turn.threadKey}`).active;
    return active && active.authorId === turn.ownerId && isRunOrigin(active.origin) ? active.origin : "";
  } catch {
    return "";
  }
}

export function buildSecretHostAction({ channelId, slug, authorId = "", threadKey = "", secretName, scope, ownerId = "", host, entrySetAt = 0, origin = "" }) {
  return {
    kind: SECRET_HOST_ACTION,
    channelId: String(channelId || ""),
    slug: String(slug || ""),
    authorId: String(authorId || ""),
    threadKey: String(threadKey || ""),
    secretName: String(secretName || ""),
    scope: String(scope || ""),
    ownerId: String(ownerId || ""),
    host: normalizeHost(host),
    // Which VERSION of the secret was asked about: a card approved after the secret was deleted and
    // re-created (or re-set) under the same name must not bless the new credential.
    entrySetAt: Number(entrySetAt) || 0,
    // The paused turn's origin (pausedTurnOrigin): decides whether the automatic continuation
    // goes on with a person's own request. Only a declared origin id is kept.
    origin: isRunOrigin(origin) ? origin : "",
  };
}

function describe(action) {
  const where = action.scope === "organization" ? "the organization-wide variable"
    : action.scope === "personal" ? `<@${action.ownerId}>'s personal variable`
      : "this conversation's variable";
  const reach = action.scope === "organization" ? " It is shared by every conversation, so approving applies in all of them." : "";
  return `Allow ${where} \`${action.secretName}\` to be sent to \`${action.host}\`?${reach}\n\n`
    + `A program in this channel's container (the turn in this thread or one of its background jobs) just tried to use it there. Approving remembers ${action.host} for this variable: `
    + "every later run, schedule and SSH session may use it on that server (and only the servers approved so far). "
    + "Deny if you do not recognise the server — the request was refused and nothing was sent.";
}

// The proxy's onApprovalNeeded hook (via egress/service.js): refusals of one request, the channel
// context and the destination. Posts one durable card per secret+server in the thread of the one
// live turn the request can be attributed to. `target` is the { turn, reason } snapshot the caller
// took when the request was refused (egress/service.js secretHostApprovalHooks, the same moment
// the 403 text was chosen); without one liveness.approvalTurnIn is read here, before anything is
// awaited.
export async function requestSecretHostApprovals(refusals, { channelId, slug, hostname, target = null } = {}) {
  const { turn } = target || approvalTurnIn(channelId);
  // Read now, before anything is awaited: the turn the card is attributed to still holds its thread.
  const origin = turn?.threadKey ? pausedTurnOrigin(slug, turn) : "";
  const host = normalizeHost(hostname);
  if (!requester || !channelId || !slug || !isValidRuleHost(host) || (await neverApprovable(host))) return [];
  const now = Date.now();
  for (const [key, at] of recent) if (now - at >= RECENT_MS) recent.delete(key);
  // No live turn (an SSH session or a background job alone): there is no thread to ask in. Several
  // live turns, or one beside other work (another thread's job, a memory review, an SSH session,
  // an editor window): the proxy cannot tell who asked, so none is asked in — the card and its
  // automatic continuation would otherwise land in a thread that did not ask, under that person's
  // name. The 403 says which case it is; an admin can approve with change_credential (type
  // `secret`, `allow_host`).
  if (!turn?.threadKey) return [];
  const out = [];
  for (const refusal of refusals) {
    if (!refusal?.secretName || !SCOPES.has(refusal.scope)) continue;
    const key = `${refusal.scope}\0${refusal.scope === "organization" ? "" : refusal.scope === "personal" ? refusal.owner || "" : channelId}\0${refusal.secretName}\0${host}`;
    if (now - (recent.get(key) || 0) < RECENT_MS) continue;
    if (pendingCardsIn(channelId) >= MAX_PENDING_PER_CHANNEL) break;
    recent.set(key, now);
    const entry = await getSecretEntry({ scope: refusal.scope, slug, userId: refusal.owner || "", name: refusal.secretName }).catch(() => null);
    if (!entry) continue;
    const action = buildSecretHostAction({
      channelId, slug, authorId: turn.ownerId, threadKey: turn.threadKey,
      secretName: refusal.secretName, scope: refusal.scope, ownerId: refusal.owner || "", host, entrySetAt: entry.setAt, origin,
    });
    out.push(await requester({
      channelId, slug, authorId: turn.ownerId, threadKey: turn.threadKey,
      toolName: `Use variable ${action.secretName} on ${host}`,
      toolInput: { details: describe(action) },
      approvalType: "agent",
      requiredTier: secretHostTier(refusal.scope),
      approveText: `Allow on ${host}`,
      denyText: "Deny",
      durableAction: action,
    }));
  }
  return out;
}

// The durable executor (server.js setDurableApprovalExecutor) for a SECRET_HOST_ACTION row.
export async function executeSecretHostApproval(record, { enqueueContinuation } = {}) {
  const action = record?.action;
  try {
    if (record?.status !== "executing" || action?.kind !== SECRET_HOST_ACTION || action.channelId !== record.channelId || action.slug !== record.slug
        || !action.secretName || !SCOPES.has(action.scope) || (action.scope === "personal" && !action.ownerId)) {
      throw new Error("Invalid saved secret approval.");
    }
    const host = normalizeHost(action.host);
    if (!isValidRuleHost(host) || host.startsWith("*.")) throw new Error("The saved server is not a host name.");
    if (await neverApprovable(host)) throw new Error(`${host} is a model API: a secret is never swapped there.`);
    // The human factor again, at execution time: the admin UI and a decision link re-check their
    // own authority on their routes; a chat click must still hold the secret's tier today.
    if (record.decidedBy !== "admin UI" && record.decidedBy !== "link") {
      const clicker = String(record.decidedBy || "");
      const admin = await isAdminPrincipal(clicker);
      if (action.scope === "organization" && !admin) throw new Error("Only an admin can approve where an organization secret may be sent.");
      if (action.scope === "personal" && !admin && clicker !== action.ownerId) throw new Error("Only the owner of a personal secret (or an admin) can approve where it may be sent.");
      if (action.scope === "channel" && !admin) {
        const entry = await getChannelEntry(action.channelId);
        const meta = await getChannelMeta(action.slug);
        const member = Boolean(entry && meta) && isAuthorized(meta, clicker, Boolean(entry.isDM), { isAdminUser: false, isApprovedUser: await isApproved(clicker) });
        if (!member) throw new Error("Only someone working in this channel (or an admin) can approve where its secret may be sent.");
      }
    }
    const entry = await getSecretEntry({ scope: action.scope, slug: action.slug, userId: action.ownerId, name: action.secretName });
    if (!entry) throw new Error(`${action.secretName} no longer exists.`);
    if ((Number(entry.setAt) || 0) !== action.entrySetAt) throw new Error(`${action.secretName} was changed after this approval was requested. Retry the request to get a fresh card.`);
    const row = await patchSecretEntry({ scope: action.scope, slug: action.slug, userId: action.ownerId, name: action.secretName, addApprovedHost: host });
    // The same event change_credential's `allow_host` records (mcp/tools/tokens.js), so the trail
    // of where a secret may go does not depend on which path approved it: the approver is the
    // actor ("admin UI", "link" or the clicker), the requester rides beside it. Never a value.
    await logEvent("secret_host_approved", {
      scope: action.scope,
      ...(action.scope === "personal" ? { user: action.ownerId } : {}),
      name: row?.name || normalizeEnvName(action.secretName),
      host,
      actor: String(record.decidedBy || ""),
      requester: action.authorId || "",
      via: "approval_card",
      channel: action.channelId || "",
      slug: action.slug || "",
    });
    let continuation = "Retry the request.";
    // The continuation's own prompt tells the session the server was approved; without one, the
    // thread's next turn is told instead (approval-decision-notes.ts).
    let sessionTold = false;
    if (enqueueContinuation && action.authorId && action.threadKey) {
      try {
        if (enqueueContinuation(record)) {
          continuation = "The agent will continue automatically in this thread.";
          sessionTold = true;
        }
      } catch {
        continuation = "The server was approved, but automatic continuation could not be queued. Say continue to retry.";
      }
    }
    return { ok: true, completed: true, sessionTold, label: "secret server approval", message: `${action.secretName} may now be used on ${host}. ${continuation}` };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function __resetSecretHostApprovals() {
  recent.clear();
  requester = null;
}
