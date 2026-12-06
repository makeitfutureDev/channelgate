import { platformSupports } from "../platforms/registry.js";

// Process-local admission while the daemon verifies Slack membership. Persisted `botMembership`
// also carries the pending state to MCP children, which cannot see this process's gate.
let enabled = false;
let epoch = 0;
// The epoch whose complete membership pass has finished. A channel the pass did NOT confirm is
// then decided (absent, archived, or not a bot channel) rather than still unknown.
let settledEpoch = -1;
const verified = new Set();

export function isSlackMembershipChannel(meta = {}) {
  // A missing or unknown platform is a stored Slack row (platformOr), so it keeps Slack's check.
  return platformSupports(meta.platform, "botMembershipVerification") && !meta.isDM && meta.type !== "im"
    && /^[CG][A-Z0-9_]+$/.test(meta.channelId || "");
}

export function invalidateSlackMembership() {
  enabled = true;
  verified.clear();
  return ++epoch;
}
export function slackMembershipEpoch() { return epoch; }
export function confirmSlackMembership(channelId, expectedEpoch = epoch) {
  if (expectedEpoch !== epoch) return false;
  verified.add(channelId);
  return true;
}
export function revokeSlackMembership(channelId) { verified.delete(channelId); }
export function settleSlackMembership(expectedEpoch = epoch) {
  if (expectedEpoch !== epoch) return false;
  settledEpoch = epoch;
  return true;
}
// Has this conversation's membership been decided since the last reconnect? True once the channel
// is confirmed, or once a complete pass for the current connection has finished. Work held while
// the answer was unknown waits for this, then runs and meets the real outcome.
export function slackMembershipSettled(channelId) {
  return !enabled || verified.has(channelId) || settledEpoch === epoch;
}
export function isMembershipUnverifiedError(error) {
  return error?.code === "channel_membership_unverified";
}
export function assertChannelMembership(meta = {}) {
  if (isSlackMembershipChannel(meta) && (meta.botMembership === "pending" || (enabled && !verified.has(meta.channelId)))) {
    throw Object.assign(new Error("Slack channel membership has not been verified. Configuration updates are paused until Slack reconnects and membership is confirmed."),
      { code: "channel_membership_unverified", status: 409, statusCode: 409 });
  }
}
