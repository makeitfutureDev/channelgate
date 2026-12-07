// "Approve <name> as a ChannelGate user?" — the card a person who is not yet a ChannelGate user
// gets posted for them. There are two kinds of people only, organization admins and approved
// users (modes.js isAuthorized), so someone who is neither is refused everywhere; when they write
// to the agent in a channel (a mention, a text trigger, a reaction) the refusal also posts ONE
// durable card in that conversation. Approving it makes the person an approved user through the
// same write and audit event as the admin dashboard's Users page (config/user-approval.ts): they
// can then use the agent in that conversation, in every conversation open to approved members
// that they are in, in a restricted conversation whose named members already include them, and
// in their own direct message. Denying changes nothing.
//
// Only an ORGANIZATION ADMIN decides it: the card's tier is "admin", the approval engine lets
// nobody else click either button (approvals.ts canResolveApproval), and the executor re-checks
// the decider against the live user store. A channel manager who is not an admin cannot. An admin
// decides it wherever it was posted, and on the admin dashboard's Approvals page, which is also
// where it is decided on a chat connection that shows no approval buttons.
//
// The card is per PERSON across the whole gateway: a message in another conversation while one is
// pending re-uses it and says where it waits, and a request an admin declined is not re-posted
// for a cooling-off period. A pending card whose conversation is gone or archived can no longer be
// decided where it was posted, so it is retired and the person's next message posts a fresh one.
// It is posted only where approval would let the person in: a conversation whose own policy would
// still refuse them (admins only or locked without them on its list, excluded) gets the plain
// refusal. Direct messages never get a card.
import { getChannelEntry, getChannelMeta, getUser, isAdmin } from "../config/store.js";
import { setManualUserApproval } from "../config/user-approval.ts";
import { restrictedConversationsNaming } from "../config/named-members.ts";
import { isAuthorized } from "./modes.js";
import { approvalActionKey, findPendingApproval, findRecentDeniedApproval, transitionApprovalRequest } from "./approval-requests.js";
import { ACCESS_REQUEST_COOLDOWN_MS } from "./channel-access-approvals.js";
import { RETIRED_TOOL_CARD_NOTICE, RETIRED_TOOL_CARD_PREFIX } from "./control-plane-approvals.js";
import { logEvent } from "../util/logger.js";

export const USER_APPROVAL_ACTION = "user_approval";
// How a retired card's saved record is marked, and what its message and a click on it then say.
export const RETIRED_CARD_PREFIX = "Retired:";
export const REPLACED_CARD_NOTICE = "This request was replaced by a newer card and decides nothing any more. An organization admin can decide the newer card in the conversation where the person wrote last, or on the admin dashboard's Approvals page.";
/**
 * The words for a click on a card that was retired: replaced by a newer card, or closed by the
 * update because it was saved under a gateway tool name retired in 0.7.3
 * (src/db/retired-tool-cards-migration.ts); "" for any other record.
 */
export function replacedCardNotice(record: { status?: string; error?: string } | null | undefined): string {
  if (record?.status !== "failed") return "";
  const error = String(record.error || "");
  if (error.startsWith(RETIRED_CARD_PREFIX)) return REPLACED_CARD_NOTICE;
  return error.startsWith(RETIRED_TOOL_CARD_PREFIX) ? RETIRED_TOOL_CARD_NOTICE : "";
}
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

// `elsewhere`: the pending card waits in another conversation than the one just written in.
export interface UserApprovalOutcome { posted?: boolean; pending?: boolean; elsewhere?: boolean; denied?: boolean; skipped?: string }

interface AccessMeta { isDM?: boolean; archived?: boolean; disabled?: boolean; [key: string]: unknown }

// The card poster (src/gateway/approvals.ts requestApproval, which renders on every surface),
// registered by server.js so this core module never imports a chat surface.
let registeredRequester: ApprovalRequester | null = null;
export function setUserApprovalRequester(requester: ApprovalRequester | null | undefined): void {
  registeredRequester = typeof requester === "function" ? requester : null;
}

// Rewrites a retired card's message where its chat system can edit one (approvals.ts
// replaceApprovalCard), registered by server.js like the poster above. Best effort.
type CardReplacer = (record: Record<string, unknown>) => Promise<unknown>;
let registeredReplacer: CardReplacer | null = null;
export function setUserApprovalCardReplacer(replacer: CardReplacer | null | undefined): void {
  registeredReplacer = typeof replacer === "function" ? replacer : null;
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

// `alsoNamedIn`: how many OTHER restricted conversations already name the person as a member when
// the card is posted. Those admit them the moment they are approved, so the admin is told. A card
// can wait for days, so the text says the number is the card's own date; the number that holds is
// counted again when the admin decides (executeUserApproval).
export function describeUserApprovalRequest(action: UserApprovalAction, { alsoNamedIn = 0 }: { alsoNamedIn?: number } = {}): string {
  const named = `${alsoNamedIn > 0 ? alsoNamedIn : "none"} did when this card was posted; the count is taken again when you decide`;
  return `Approve ${whoOf(action)} as a ChannelGate user?${action.note ? `\n${action.note}` : ""}\n\nApproving makes them an approved user, the same as approving them on the admin dashboard's Users page: they can use the agent in this conversation, in any conversation open to approved members that they are a member of, and in their own direct message. A restricted conversation whose named members already include them admits them too (${named}). It gives no admin rights. Only an organization admin can decide this.`;
}

// Can the saved card still be decided where it was posted? Not when its conversation is gone,
// re-created under another record, archived (which is also what the chat system removing the
// agent from it records) or disabled.
async function cardConversationActive(record: { channelId?: string; slug?: string }): Promise<boolean> {
  const entry = await getChannelEntry(record.channelId);
  const meta: AccessMeta | null = entry ? await getChannelMeta(record.slug) : null;
  return Boolean(entry && entry.slug === record.slug && meta && !meta.archived && !meta.disabled);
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
    let existing = findPendingApproval(actionKey);
    if (existing && !(await cardConversationActive(existing))) {
      // Nobody can decide that card where it is any more; it must not answer for the person
      // forever (a durable request never expires). Not a decline: no cooling-off period starts.
      if (transitionApprovalRequest(existing.id, "pending", "failed", { error: `${RETIRED_CARD_PREFIX} the conversation this card was posted in is no longer active.` })) {
        await logEvent("user_approval_request_retired", { channel: existing.channelId || "", slug: existing.slug || "", author: action.authorId }).catch(() => {});
        // The old card still shows its buttons to whoever can see it. Say on it that a newer card
        // replaced it, where its chat system can edit a message and still reaches the conversation.
        await registeredReplacer?.(existing).catch(() => {});
      }
      existing = findPendingApproval(actionKey);
    }
    if (existing?.msgTs) return { pending: true, ...(existing.channelId !== action.channelId ? { elsewhere: true } : {}) };
    if (existing?.action?.kind === USER_APPROVAL_ACTION) action = existing.action as UserApprovalAction;
    const alsoNamedIn = (await restrictedConversationsNaming(action.authorId, { exceptChannelId: action.channelId }).catch(() => [])).length;
    const result = await request({
      channelId: action.channelId, slug: action.slug, authorId: action.authorId, threadKey: action.threadKey,
      toolName: "ChannelGate user approval",
      toolInput: { details: describeUserApprovalRequest(action, { alsoNamedIn }) },
      approvalType: "agent",
      approveText: "Approve as a user",
      denyText: "Decline",
      requiredTier: "admin",
      durableAction: action,
    });
    if (!result?.pending) return { skipped: result?.reason || "not-posted" };
    await logEvent("user_approval_requested", { channel: action.channelId, slug: action.slug, author: action.authorId }).catch(() => {});
    if (!existing && !/already|still pending/i.test(String(result.reason || ""))) return { posted: true };
    return { pending: true, ...(action.channelId !== String(channelId) ? { elsewhere: true } : {}) };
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
    // The same write and the same audit event as the Users page's Approve (web/routes/users.js,
    // through config/user-approval.ts). A person the gateway has no record of yet gets one, under
    // the name the chat system gave for them.
    const decided = await setManualUserApproval(action.authorId, {
      approved: true, decidedBy: decider, source: "approval_card", channel: action.channelId, slug: action.slug,
      patch: !existing?.name && action.requesterName && action.requesterName !== action.authorId ? { name: action.requesterName } : {},
    });
    // Counted at the decision, not when the card was posted. The card is read by everyone in this
    // conversation, so it gives the number; which conversations is in the `user_approved` audit
    // event, which the admin dashboard's Activity page shows (and in the Users page's own answer
    // when the approval is made there).
    const named = decided.namedIn.length;
    const alsoAdmitted = named ? ` ${named} restricted conversation${named === 1 ? "" : "s"} that already named them admit${named === 1 ? "s" : ""} them now (the admin dashboard's Activity page lists which, under Admin & security events).` : "";
    return { ok: true, completed: true, label: "user approval", message: `${who} is now an approved ChannelGate user. Ask them to send their message again.${alsoAdmitted}` };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
