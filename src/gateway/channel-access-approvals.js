// Per-person channel access requests, for people who ARE approved ChannelGate users. When an
// approved user the channel's policy does not admit (an admins-only or locked channel they are not
// named in) writes to the agent there (a mention, a text trigger, a reaction), the refusal also
// posts ONE durable approval card in the conversation: "Allow <name> to use the agent in this
// channel?". Approving it adds the person to the channel's named members (meta.allowedUsers)
// through the same audited write as Settings → Access; denying changes nothing. Only an
// organization admin or a manager of THIS channel (canManage) can decide — the card's tier is
// "manage", and the executor re-checks the decider against the live record. The card is per person
// per channel: a repeat message while one is pending re-uses it, and a request a manager declined
// is not re-posted for a cooling-off period. Direct messages never get a card.
//
// Someone who is NOT an approved user never gets this card and is never added by it: the list
// admits approved users only, and becoming one is an organization admin's decision on its own
// card (user-approval-requests.ts).
import { getChannelEntry, getChannelMeta, isAdminPrincipal, isApproved } from "../config/store.js";
import { changeChannelSettings } from "../config/channel-settings-service.ts";
import { canManage, isAuthorized } from "./modes.js";
import { approvalActionKey, findRecentDeniedApproval } from "./approval-requests.js";
import { logEvent } from "../util/logger.js";

export const CHANNEL_ACCESS_ACTION = "channel_access";
// A declined request is not re-posted for a day: a person retrying their message must not turn
// the channel into a stream of cards. A manager can still add them from Settings → Access.
export const ACCESS_REQUEST_COOLDOWN_MS = 24 * 60 * 60_000;

// The card poster (src/gateway/approvals.ts requestApproval, which renders on every surface),
// registered by server.js so this core module never imports a chat surface.
let registeredRequester = null;
export function setChannelAccessApprovalRequester(requester) {
  registeredRequester = typeof requester === "function" ? requester : null;
}

const label = (value, max = 120) => String(value || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

// The exact action one card carries. The display name and platform note are presentation only;
// the authority-bearing fields are the channel, its record and the requester.
export function channelAccessAction({ channelId, slug, requesterId, requesterName = "", note = "" }) {
  return {
    kind: CHANNEL_ACCESS_ACTION,
    channelId: String(channelId || ""),
    slug: String(slug || ""),
    authorId: String(requesterId || ""),
    // One card per person per channel, whichever thread they wrote in.
    threadKey: "",
    requesterName: label(requesterName) || String(requesterId || ""),
    note: label(note, 200),
  };
}

export function describeChannelAccessRequest(action) {
  const who = action.requesterName && action.requesterName !== action.authorId
    ? `${action.requesterName} (${action.authorId})` : action.authorId;
  return `Allow ${who} to use the agent in this channel?${action.note ? `\n${action.note}` : ""}\n\nApproving adds them to this channel's named members (Settings → Access). They are already an approved ChannelGate user; this changes nothing anywhere else and gives no admin rights.`;
}

// Ask for access on a refusal. `request` overrides the registered poster (tests). Returns
// { posted, pending, denied, skipped } for the refusal text; never throws.
export async function requestChannelAccess({ request = registeredRequester, channelId, slug, meta, isDM = false, requesterId, requesterName = "", note = "", threadKey = "", now = Date.now() } = {}) {
  try {
    if (isDM || meta?.isDM || !channelId || !slug || !requesterId || typeof request !== "function") return { skipped: "not-applicable" };
    // An explicit exclusion is a manager's decision about this person; it is not re-asked.
    if (Array.isArray(meta?.excludedUsers) && meta.excludedUsers.includes(requesterId)) return { skipped: "excluded" };
    if (meta?.archived || meta?.disabled) return { skipped: "inactive" };
    // The named-members list admits approved users only: there is nothing to ask a manager for
    // on behalf of someone who is not one.
    if (!(await isApproved(requesterId))) return { skipped: "not-approved" };
    const action = channelAccessAction({ channelId, slug, requesterId, requesterName, note });
    if (findRecentDeniedApproval(approvalActionKey(action), now - ACCESS_REQUEST_COOLDOWN_MS)) return { denied: true };
    const result = await request({
      channelId, slug, authorId: requesterId, threadKey,
      toolName: "Channel access request",
      toolInput: { details: describeChannelAccessRequest(action) },
      approvalType: "agent",
      approveText: "Allow in this channel",
      denyText: "Decline",
      requiredTier: "manage",
      durableAction: action,
    });
    if (!result?.pending) return { skipped: result?.reason || "not-posted" };
    await logEvent("channel_access_requested", { channel: channelId, slug, author: requesterId }).catch(() => {});
    return /already|still pending/i.test(String(result.reason || "")) ? { pending: true } : { posted: true };
  } catch (error) {
    return { skipped: String(error?.message || error) };
  }
}

// The durable executor for an approved card. Re-validates the channel and the decider against the
// LIVE record and the requester against the live user store, then adds the requester to the named
// members (and lifts no exclusion: an excluded person never got a card). Idempotent: a person already admitted is reported as such.
export async function executeChannelAccessApproval(record) {
  const action = record?.action;
  try {
    if (record?.status !== "executing" || action?.kind !== CHANNEL_ACCESS_ACTION || !action.authorId
      || action.channelId !== record.channelId || action.slug !== record.slug || action.authorId !== record.authorId) {
      throw new Error("Invalid saved channel access request.");
    }
    const entry = await getChannelEntry(action.channelId);
    const meta = await getChannelMeta(action.slug);
    if (!entry || entry.slug !== action.slug || !meta || (meta.channelId && meta.channelId !== action.channelId)) {
      throw new Error("The request's channel no longer matches its original destination.");
    }
    if (entry.isDM || meta.isDM) throw new Error("Direct messages are governed by user approval, not channel access.");
    if (meta.archived) throw new Error("This channel is archived.");
    // The human factor. The admin UI acts as an admin; a decision link is never minted for this
    // card (the requester cannot decide it), so "link" is refused like anyone else without rank.
    const decider = String(record.decidedBy || "");
    if (decider !== "admin UI") {
      const admin = await isAdminPrincipal(decider);
      const approved = await isApproved(decider);
      const roles = { authorId: decider, isAdminUser: admin, isApprovedUser: approved };
      if (!admin && !(isAuthorized(meta, decider, false, roles) && canManage(meta, roles))) {
        throw new Error("Only an admin or a manager of this channel can approve access here.");
      }
    }
    if (!(await isApproved(action.authorId))) {
      throw new Error("This person is not an approved ChannelGate user, so a channel's list cannot admit them. An organization admin approves users.");
    }
    if (Array.isArray(meta.excludedUsers) && meta.excludedUsers.includes(action.authorId)) {
      throw new Error("This person is excluded from this channel in Settings → Access. Remove the exclusion there first.");
    }
    // The shared audited write (config/channel-settings-service.ts): the record replaced is read
    // inside the write, the audit row lists the changed key only, and its own rule (a named member
    // is an admin or an approved user) is asked there too, at the instant of the write.
    const after = await changeChannelSettings({
      channelId: action.channelId, slug: action.slug, actor: decider, source: "access_request",
      patch: (current) => {
        if (current.archived) return null;
        const list = Array.isArray(current.allowedUsers) ? current.allowedUsers : [];
        return list.includes(action.authorId) ? null : { allowedUsers: [...list, action.authorId] };
      },
    });
    const who = action.requesterName || action.authorId;
    if (!after) return { ok: true, completed: true, label: "channel access", message: `${who} can already use the agent here.` };
    await logEvent("channel_access_granted", { channel: action.channelId, slug: action.slug, author: action.authorId, decidedBy: decider }).catch(() => {});
    return { ok: true, completed: true, label: "channel access", message: `${who} can now use the agent in this channel. Ask them to send their message again.` };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
