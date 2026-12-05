// "Approve <name> as a ChannelGate user?" — the card a person who is not yet a ChannelGate user
// gets posted for them. There are two kinds of people only, organization admins and approved
// users (modes.js isAuthorized), so someone who is neither is refused everywhere; when they write
// to the agent in a channel (a mention, a text trigger, a reaction) the refusal also posts ONE
// durable card in that conversation. Approving it makes the person an approved user through the
// same record change the admin dashboard's Users page writes (config/store.js
// manualApprovalPatch): they can then use the agent in that conversation, in every conversation
// open to approved members that they are in, and in their own direct message. Denying changes
// nothing.
//
// Only an ORGANIZATION ADMIN decides it: the card's tier is "admin", the approval engine lets
// nobody else click either button (approvals.ts canResolveApproval), and the executor re-checks
// the decider against the live user store. A channel manager who is not an admin cannot.
//
// The card is per PERSON across the whole gateway: a message in another conversation while one is
// pending re-uses it, and a request an admin declined is not re-posted for a cooling-off period.
// It is posted only where approval would let the person in: a conversation whose own policy would
// still refuse them (admins only or locked without them on its list, excluded) gets the plain
// refusal. Direct messages never get a card.
import { getChannelEntry, getChannelMeta, getUser, isAdmin, manualApprovalPatch, setUser } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { approvalActionKey, findPendingApproval, findRecentDeniedApproval } from "./approval-requests.js";
import { ACCESS_REQUEST_COOLDOWN_MS } from "./channel-access-approvals.js";
import { logEvent } from "../util/logger.js";

export const USER_APPROVAL_ACTION = "user_approval";
// What the admin dashboard's Approvals page decides as (web/routes/approvals.js): an admin session.
const ADMIN_UI_DECIDER = "admin UI";

export interface UserApprovalAction {
  kind: typeof USER_APPROVAL_ACTION;
  channelId: string;
  slug: string;
  authorId: string;
  threadKey: string;
  requesterName: string;
  note: string;
}

interface ApprovalRequestResult { pending?: boolean; reason?: string }
type ApprovalRequester = (request: Record<string, unknown>) => Promise<ApprovalRequestResult | null | undefined>;

export interface UserApprovalOutcome { posted?: boolean; pending?: boolean; denied?: boolean; skipped?: string }

interface AccessMeta { isDM?: boolean; archived?: boolean; disabled?: boolean; [key: string]: unknown }

// The card poster (src/gateway/approvals.ts requestApproval, which renders on every surface),
// registered by server.js so this core module never imports a chat surface.
let registeredRequester: ApprovalRequester | null = null;
export function setUserApprovalRequester(requester: ApprovalRequester | null | undefined): void {
  registeredRequester = typeof requester === "function" ? requester : null;
}

const label = (value: unknown, max = 120) => String(value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

// The exact action one card carries. The person is the authority-bearing field: the conversation
// is where the card lives (and is left out of the action key, so there is one card per person),
// the display name and note are presentation only.
export function userApprovalAction({ channelId, slug, requesterId, requesterName = "", note = "", threadKey = "" }: { channelId?: string; slug?: string; requesterId?: string; requesterName?: string; note?: string; threadKey?: string }): UserApprovalAction {
  return {
    kind: USER_APPROVAL_ACTION,
    channelId: String(channelId || ""),
    slug: String(slug || ""),
    authorId: String(requesterId || ""),
    threadKey: String(threadKey || ""),
    requesterName: label(requesterName) || String(requesterId || ""),
    note: label(note, 200),
  };
}

const whoOf = (action: UserApprovalAction) => action.requesterName && action.requesterName !== action.authorId
  ? `${action.requesterName} (${action.authorId})` : action.authorId;

export function describeUserApprovalRequest(action: UserApprovalAction): string {
  return `Approve ${whoOf(action)} as a ChannelGate user?${action.note ? `\n${action.note}` : ""}\n\nApproving makes them an approved user, the same as approving them on the admin dashboard's Users page: they can use the agent in this conversation, in any conversation open to approved members that they are a member of, and in their own direct message. It gives no admin rights. Only an organization admin can decide this.`;
}

// Ask an admin to approve the person on a refusal. `request` overrides the registered poster
// (tests). Returns { posted, pending, denied, skipped } for the refusal text; never throws.
export async function requestUserApproval({ request = registeredRequester, channelId, slug, meta, isDM = false, requesterId, requesterName = "", note = "", threadKey = "", now = Date.now() }: {
  request?: ApprovalRequester | null; channelId?: string; slug?: string; meta?: AccessMeta | null; isDM?: boolean;
  requesterId?: string; requesterName?: string; note?: string; threadKey?: string; now?: number;
} = {}): Promise<UserApprovalOutcome> {
  try {
    if (isDM || meta?.isDM || !channelId || !slug || !requesterId || typeof request !== "function") return { skipped: "not-applicable" };
    if (meta?.archived || meta?.disabled) return { skipped: "inactive" };
    const user = await getUser(requesterId);
    if (user?.approved || user?.isAdmin) return { skipped: "already-approved" };
    // Approval must be what stands between this person and this conversation. Where the
    // conversation's own policy would refuse them as an approved user too, the card would promise
    // something approving does not give.
    if (!isAuthorized(meta || {}, requesterId, false, { isAdminUser: false, isApprovedUser: true })) return { skipped: "policy" };
    let action = userApprovalAction({ channelId, slug, requesterId, requesterName, note, threadKey });
    const actionKey = approvalActionKey(action);
    if (findRecentDeniedApproval(actionKey, now - ACCESS_REQUEST_COOLDOWN_MS)) return { denied: true };
    // One card per person: a pending one, wherever it was posted, answers this message too. It is
    // handed back to the engine only when its card never reached the conversation (a crash between
    // saving and posting), addressed to the conversation and thread it was saved for.
    const existing = findPendingApproval(actionKey);
    if (existing?.msgTs) return { pending: true };
    if (existing?.action?.kind === USER_APPROVAL_ACTION) action = existing.action as UserApprovalAction;
    const result = await request({
      channelId: action.channelId, slug: action.slug, authorId: action.authorId, threadKey: action.threadKey,
      toolName: "ChannelGate user approval",
      toolInput: { details: describeUserApprovalRequest(action) },
      approvalType: "agent",
      approveText: "Approve as a user",
      denyText: "Decline",
      requiredTier: "admin",
      durableAction: action,
    });
    if (!result?.pending) return { skipped: result?.reason || "not-posted" };
    await logEvent("user_approval_requested", { channel: action.channelId, slug: action.slug, author: action.authorId }).catch(() => {});
    return existing || /already|still pending/i.test(String(result.reason || "")) ? { pending: true } : { posted: true };
  } catch (error) {
    return { skipped: String((error as Error)?.message || error) };
  }
}

interface SavedApproval {
  status?: string;
  channelId?: string;
  slug?: string;
  authorId?: string;
  decidedBy?: string;
  action?: Partial<UserApprovalAction> & { kind?: string };
}

// The durable executor for an approved card. Trusts nothing but the saved record: the person is
// the one the card was posted for, and the decider is re-checked against the LIVE user store.
// Idempotent: a person already approved is reported as such.
export async function executeUserApproval(record: SavedApproval | null | undefined) {
  const action = record?.action;
  try {
    if (record?.status !== "executing" || action?.kind !== USER_APPROVAL_ACTION || !action.authorId
      || action.channelId !== record.channelId || action.slug !== record.slug || action.authorId !== record.authorId) {
      throw new Error("Invalid saved user approval request.");
    }
    const entry = await getChannelEntry(action.channelId);
    const meta = await getChannelMeta(action.slug);
    if (!entry || entry.slug !== action.slug || !meta || (meta.channelId && meta.channelId !== action.channelId)) {
      throw new Error("The request's conversation no longer matches its original destination.");
    }
    // The human factor: an organization admin, now. The admin dashboard acts as one; a decision
    // link is never minted for this card (the person it is about cannot decide it).
    const decider = String(record.decidedBy || "");
    if (decider !== ADMIN_UI_DECIDER && !(await isAdmin(decider))) {
      throw new Error("Only an organization admin can approve a ChannelGate user.");
    }
    const who = action.requesterName || action.authorId;
    const existing = await getUser(action.authorId);
    if (existing?.approved || existing?.isAdmin) {
      return { ok: true, completed: true, label: "user approval", message: `${who} is already an approved ChannelGate user.` };
    }
    // The same write as the Users page's Approve (web/routes/users.js). A person the gateway has
    // no record of yet gets one, under the name the chat system gave for them.
    await setUser(action.authorId, {
      ...manualApprovalPatch(true),
      ...(!existing?.name && action.requesterName && action.requesterName !== action.authorId ? { name: action.requesterName } : {}),
    });
    await logEvent("user_approved", { author: action.authorId, decidedBy: decider, channel: action.channelId, slug: action.slug, source: "approval_card" }).catch(() => {});
    return { ok: true, completed: true, label: "user approval", message: `${who} is now an approved ChannelGate user. Ask them to send their message again.` };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
