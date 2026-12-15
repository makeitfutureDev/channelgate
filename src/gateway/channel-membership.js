import { platformSupports } from "../platforms/registry.js";

// Process-local admission while the daemon verifies Slack membership. Persisted `botMembership`
// also carries the pending state to MCP children, which cannot see this process's gate.
let enabled = false;
let epoch = 0;
// The epoch whose complete membership pass has finished. A channel the pass did NOT confirm is
// then decided (absent, archived, or not a bot channel) rather than still unknown.
let settledEpoch = -1;
const verified = new Set();
// Callers waiting for a conversation's membership to be decided (waitForSlackMembership). Each is
// re-checked whenever the gate's state moves.
const waiters = new Set();
function changed() {
  for (const check of [...waiters]) check();
}

export function isSlackMembershipChannel(meta = {}) {
  // A missing or unknown platform is a stored Slack row (platformOr), so it keeps Slack's check.
  return platformSupports(meta.platform, "botMembershipVerification") && !meta.isDM && meta.type !== "im"
    && /^[CG][A-Z0-9_]+$/.test(meta.channelId || "");
}

export function invalidateSlackMembership() {
  enabled = true;
  verified.clear();
  ++epoch;
  changed();
  return epoch;
}
export function slackMembershipEpoch() { return epoch; }
export function confirmSlackMembership(channelId, expectedEpoch = epoch) {
  if (expectedEpoch !== epoch) return false;
  verified.add(channelId);
  changed();
  return true;
}
export function revokeSlackMembership(channelId) { verified.delete(channelId); changed(); }
export function settleSlackMembership(expectedEpoch = epoch) {
  if (expectedEpoch !== epoch) return false;
  settledEpoch = epoch;
  changed();
  return true;
}
// Is this conversation confirmed for the current connection (or is the gate not in force)?
export function isSlackMembershipVerified(channelId) {
  return !enabled || verified.has(channelId);
}
// Resolves true once this conversation's membership is decided for the current connection
// (slackMembershipSettled), false when `timeoutMs` passes first. Work that must not fail merely
// because a reconnect's membership pass is still running waits here, then meets the real outcome.
export function waitForSlackMembership(channelId, { timeoutMs = 60_000 } = {}) {
  if (slackMembershipSettled(channelId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const finish = (value) => { clearTimeout(timer); waiters.delete(check); resolve(value); };
    function check() { if (slackMembershipSettled(channelId)) finish(true); }
    timer = setTimeout(() => finish(false), Math.max(0, Number(timeoutMs) || 0));
    timer.unref?.();
    waiters.add(check);
  });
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
