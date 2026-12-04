// How a caller is told that a conversation's channel gate refused a write or a run. The gates
// (assertChannelNotArchived in folders.js, assertChannelMembership in channel-membership.js) throw
// a 409 whose message is not marked exposable, so the web error handler answered both with a bare
// "bad request" (2026-12-04 QA, API-CONV-02). One wording for every HTTP surface — the run API and
// the admin channel routes — so a caller can tell a transient pause from a malformed request:
//   - membership being verified again after Slack reconnected (an admin Settings save reconnects
//     Slack): a retryable 503;
//   - a channel archived because the bot was removed: 409 with that reason.
import { isMembershipUnverifiedError } from "./channel-membership.js";

export const MEMBERSHIP_REVERIFY_RETRY =
  "This conversation's Slack membership is being verified again after Slack reconnected. Retry shortly.";

export interface ChannelGateRefusal {
  status: 503 | 409;
  error: string;
  code: "channel_membership_unverified" | "channel_archived";
}

interface GateError {
  code?: unknown;
  message?: unknown;
}

export function channelGateRefusal(error: unknown): ChannelGateRefusal | null {
  if (isMembershipUnverifiedError(error)) {
    return { status: 503, error: MEMBERSHIP_REVERIFY_RETRY, code: "channel_membership_unverified" };
  }
  const gate = error as GateError | null | undefined;
  if (gate?.code === "channel_archived") {
    return { status: 409, error: String(gate.message || "This channel is archived."), code: "channel_archived" };
  }
  return null;
}
