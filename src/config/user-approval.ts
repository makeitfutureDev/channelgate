// A person approved (or un-approved) BY A PERSON: one write and one audit event, whichever door
// the decision came through. The admin dashboard's Users page and the admin-only "Approve <name>
// as a ChannelGate user?" card (gateway/user-approval-requests.ts) both call this, so the record
// change (./store.js manualApprovalPatch) and its trail (`user_approved` / `user_unapproved`,
// naming who decided and where) cannot drift apart.
//
// Authority is the caller's: each door decides who may make the decision before it gets here.
import { manualApprovalPatch, setUser } from "./store.js";
import { logEvent } from "../util/logger.js";

export interface ManualUserApproval {
  approved: boolean;
  /** Who decided: a chat user id, or the admin dashboard's own principal ("admin UI"). */
  decidedBy: string;
  /** The door, as the audit row names it ("admin_ui", "approval_card"). */
  source: string;
  /** Other fields of the same save (the Users page saves a person's whole form at once). */
  patch?: Record<string, unknown>;
  /** The conversation an approval card was decided in. */
  channel?: string;
  slug?: string;
}

interface UserRecord { approved?: boolean; [key: string]: unknown }

// The event is written only when the person's approval actually changed: the Users page sends the
// tick with every save of a person's form.
export async function setManualUserApproval(userId: string, { approved, decidedBy, source, patch = {}, channel = "", slug = "" }: ManualUserApproval): Promise<UserRecord> {
  let changed = false;
  const saved: UserRecord = await setUser(userId, (existing: UserRecord | null) => {
    changed = Boolean(existing?.approved) !== Boolean(approved);
    return { ...patch, ...manualApprovalPatch(approved) };
  });
  if (changed) {
    await logEvent(approved ? "user_approved" : "user_unapproved", { author: userId, decidedBy, source, channel, slug }).catch(() => {});
  }
  return saved;
}
