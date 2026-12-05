// What a refused author's message asks for, decided once for every chat system. A person who is
// not a ChannelGate user yet gets the admin-only card that makes them one
// (user-approval-requests.ts); an approved user whom this channel's own policy does not admit gets
// the channel's card for its managers (channel-access-approvals.js). A direct message gets neither.
// The result feeds modes.js accessRequestReply.
import { isApproved } from "../config/store.js";
import { requestChannelAccess } from "./channel-access-approvals.js";
import { requestUserApproval } from "./user-approval-requests.ts";

export interface AccessRequestInput {
  channelId?: string;
  slug?: string;
  meta?: { isDM?: boolean; [key: string]: unknown } | null;
  isDM?: boolean;
  requesterId?: string;
  requesterName?: string;
  note?: string;
  threadKey?: string;
}

export interface AccessRequestOutcome { kind?: "user" | "channel"; posted?: boolean; pending?: boolean; elsewhere?: boolean; denied?: boolean; skipped?: string }

// Never throws: a card that could not be asked for leaves the plain refusal.
export async function requestAccessOnRefusal(input: AccessRequestInput = {}): Promise<AccessRequestOutcome> {
  try {
    if (input.isDM || input.meta?.isDM || !input.requesterId) return {};
    if (await isApproved(input.requesterId)) return { kind: "channel", ...(await requestChannelAccess(input)) };
    return { kind: "user", ...(await requestUserApproval(input)) };
  } catch (error) {
    return { skipped: String((error as Error)?.message || error) };
  }
}
